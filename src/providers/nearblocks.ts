import { getChain } from "@agntn/chains";
import { z } from "zod";
import { buildQuery, normalizeBaseUrl } from "../core/client.ts";
import { ExplorerError, NotFoundError, UnsupportedChainError } from "../core/errors.ts";
import { Provider } from "../core/provider.ts";
import { formatWei, historyPage } from "../core/types.ts";
import type {
  Balance,
  BlockInfo,
  ChainKey,
  ProviderCapabilities,
  ProviderConfig,
  TokenBalance,
  TokenBalanceOptions,
  TokenTransfer,
  TokenTransferOptions,
  Transaction,
  TxHistoryOptions,
} from "../core/types.ts";

const DECIMALS = 24;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

function assertChain(chain: ChainKey): void {
  if (chain !== "near") throw new UnsupportedChainError(chain, NearBlocks.key);
}

function accountPath(address: string, chain: ChainKey): string {
  assertChain(chain);
  try {
    getChain("near").assertAddress(address);
  } catch {
    throw new ExplorerError("Invalid NEAR account ID", NearBlocks.key);
  }
  return `/accounts/${address}`;
}

function units() {
  return z.string().regex(/^\d+$/);
}

function height() {
  return units().transform(Number).pipe(z.int().nonnegative());
}

function timestamp(ns: string): string {
  return new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();
}

function transaction() {
  return z
    .looseObject({
      transaction_hash: z.string().min(1),
      signer_account_id: z.string(),
      receiver_account_id: z.string(),
      block: z.looseObject({
        block_height: units().refine((value) => Number.isSafeInteger(Number(value))),
      }),
      block_timestamp: units().max(20),
      actions: z.array(z.looseObject({ action: z.string(), method: z.string().nullish() })),
      actions_agg: z.looseObject({ deposit: units() }),
      outcomes: z.looseObject({ status: z.boolean().optional() }),
      outcomes_agg: z.looseObject({ transaction_fee: units(), gas_used: units().optional() }),
    })
    .transform((tx): Transaction => {
      const call = tx.actions.find((action) => action.action === "FUNCTION_CALL");
      const value = tx.actions_agg.deposit;
      return {
        hash: tx.transaction_hash,
        blockNumber: Number(tx.block.block_height),
        timestamp: timestamp(tx.block_timestamp),
        raw: tx,
        tokenTransfers: [],
        from: tx.signer_account_id,
        to: tx.receiver_account_id,
        value,
        valueFormatted: formatWei(value, DECIMALS),
        fee: tx.outcomes_agg.transaction_fee,
        ...(tx.outcomes_agg.gas_used !== undefined && { gasUsed: tx.outcomes_agg.gas_used }),
        status:
          tx.outcomes.status === undefined ? "pending" : tx.outcomes.status ? "success" : "failed",
        isContractInteraction: call !== undefined,
        ...(call?.method && { functionName: call.method }),
      };
    });
}

function tokenMeta() {
  return z.object({
    symbol: z.string(),
    decimals: z.int().min(0).max(255),
    name: z.string().nullish(),
  });
}

function holding() {
  return z
    .object({
      contract: z.string(),
      amount: units(),
      meta: tokenMeta().extend({ price: z.string().nullish() }),
    })
    .transform(({ contract, amount, meta }): TokenBalance => ({
      contract,
      symbol: meta.symbol,
      ...(meta.name && { name: meta.name }),
      decimals: meta.decimals,
      balance: amount,
      balanceFormatted: formatWei(amount, meta.decimals),
      ...(meta.price && Number.isFinite(Number(meta.price)) && { priceUsd: Number(meta.price) }),
    }));
}

function transfer(address: string) {
  return z
    .object({
      cause: z.literal("TRANSFER"),
      affected_account_id: z.literal(address),
      involved_account_id: z.string(),
      contract_account_id: z.string(),
      delta_amount: z.string().regex(/^-?\d+$/),
      block: z.object({ block_height: height() }),
      block_timestamp: units().max(20).transform(timestamp),
      transaction_hash: z.string().min(1),
      meta: tokenMeta(),
    })
    .transform((row): TokenTransfer => {
      const outgoing = row.delta_amount.startsWith("-");
      const value = outgoing ? row.delta_amount.slice(1) : row.delta_amount;
      return {
        contract: row.contract_account_id,
        symbol: row.meta.symbol,
        ...(row.meta.name && { name: row.meta.name }),
        decimals: row.meta.decimals,
        value,
        valueFormatted: formatWei(value, row.meta.decimals),
        from: outgoing ? address : row.involved_account_id,
        to: outgoing ? row.involved_account_id : address,
        txHash: row.transaction_hash,
        blockNumber: row.block.block_height,
        timestamp: row.block_timestamp,
      };
    });
}

function windowOf(options: Readonly<TxHistoryOptions>) {
  if (options.sort === "asc")
    throw new ExplorerError("NearBlocks lists history newest first only", NearBlocks.key);
  if (options.startBlock !== undefined || options.endBlock !== undefined)
    throw new ExplorerError("NearBlocks history takes no block bounds", NearBlocks.key);
  return historyPage(options, { maxRows: 250, provider: NearBlocks.key });
}

export class NearBlocks extends Provider {
  static readonly key = "nearblocks";
  private readonly base: string;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(config: Readonly<ProviderConfig> = {}) {
    super(config);
    this.base = normalizeBaseUrl(config.baseUrl ?? "https://api.nearblocks.io/v3");
    const key = config.apiKey ?? process.env.NEARBLOCKS_API_KEY;
    this.headers = key ? { Authorization: `Bearer ${key}` } : {};
  }

  get capabilities(): ProviderCapabilities {
    return {
      balances: true,
      txHistory: true,
      txDetail: true,
      utxos: false,
      pubkeys: false,
      contractInfo: false,
      tokenBalances: true,
      tokenTransfers: true,
      gasData: false,
      blockInfo: true,
    };
  }

  private async read<T>(path: string, schema: Pick<z.ZodType<T>, "safeParse">): Promise<T> {
    const raw = await this.getJSON<unknown>(`${this.base}${path}`, { headers: this.headers });
    const parsed = schema.safeParse(raw);
    if (!parsed.success)
      throw new ExplorerError(`Invalid NearBlocks response for ${path.split("?")[0]}`, this.name);
    return parsed.data;
  }

  private async one<T>(path: string, schema: Pick<z.ZodType<T>, "nullable">): Promise<T> {
    const { data } = await this.read(path, z.object({ data: schema.nullable() }));
    if (data === null) throw new NotFoundError(path, this.name);
    return data;
  }

  private async rows<T>(
    path: string,
    row: () => z.ZodType<T>,
    options: Readonly<{
      limit: number;
      offset: number;
      cause?: string;
      contract?: string;
    }> = { limit: Infinity, offset: 0 },
  ): Promise<T[]> {
    const { limit, offset, cause, contract } = options;
    const end = offset + limit;
    const schema = z.object({
      data: z.array(row()),
      meta: z.object({ next_page: z.string().nullish() }).nullish(),
    });
    const rows: T[] = [];
    let next: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = buildQuery({
        limit: Math.min(PAGE_SIZE, end - rows.length),
        next,
        cause,
        contract,
      });
      const result = await this.read(`${path}${query}`, schema);
      rows.push(...result.data);
      const cursor = result.meta?.next_page;
      if (!cursor || rows.length >= end)
        return offset === 0 && rows.length <= end ? rows : rows.slice(offset, end);
      if (cursor === next) throw new ExplorerError("NearBlocks repeated a page cursor", this.name);
      next = cursor;
    }
    throw new ExplorerError("NearBlocks still has results after ten pages", this.name);
  }

  async getBalance(address: string, chain: ChainKey = "near"): Promise<Balance> {
    const data = await this.one(
      `${accountPath(address, chain)}/balance`,
      z.object({
        account_id: z.literal(address),
        amount: units(),
        block_height: height().optional(),
      }),
    );
    return this.snapshotBalance(
      {
        address,
        chain,
        balance: data.amount,
        balanceFormatted: formatWei(data.amount, DECIMALS),
        symbol: "NEAR",
      },
      { blockNumber: data.block_height ?? null },
    );
  }

  async getTxHistory(
    address: string,
    chain: ChainKey = "near",
    options: Readonly<TxHistoryOptions> = {},
  ): Promise<Transaction[]> {
    return this.rows(`${accountPath(address, chain)}/txns`, transaction, windowOf(options));
  }

  override async getTxDetail(hash: string, chain: ChainKey = "near"): Promise<Transaction> {
    assertChain(chain);
    try {
      getChain("near").assertTxid(hash);
    } catch {
      throw new ExplorerError("Invalid NEAR transaction hash", this.name);
    }
    return this.one(
      `/txns/${hash}`,
      transaction().refine((tx) => tx.hash === hash),
    );
  }

  override async getTokenBalances(
    address: string,
    chain: ChainKey = "near",
    options: Readonly<TokenBalanceOptions> = {},
  ): Promise<TokenBalance[]> {
    const rows = await this.rows(`${accountPath(address, chain)}/assets/fts`, holding);
    return options.nonZeroOnly ? rows.filter((row) => row.balance !== "0") : rows;
  }

  override async getTokenTransfers(
    address: string,
    chain: ChainKey = "near",
    options: Readonly<TokenTransferOptions> = {},
  ): Promise<TokenTransfer[]> {
    const path = `${accountPath(address, chain)}/ft-txns`;
    if (options.token !== undefined) accountPath(options.token, chain);
    return this.rows(path, () => transfer(address), {
      ...windowOf(options),
      cause: "TRANSFER",
      ...(options.token !== undefined && { contract: options.token }),
    });
  }

  override async getBlockInfo(blockNumber: number, chain: ChainKey = "near"): Promise<BlockInfo> {
    assertChain(chain);
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0)
      throw new ExplorerError("NEAR block height must be a non-negative integer", this.name);
    const block = await this.one(
      `/blocks/${blockNumber}`,
      z.object({
        block_height: z.literal(String(blockNumber)),
        block_hash: z.string(),
        prev_block_hash: z.string(),
        block_timestamp: units().max(20).transform(timestamp),
        author_account_id: z.string(),
        chunks_agg: z.object({ gas_used: units(), gas_limit: units() }),
        transactions_agg: z.object({ count: z.int().nonnegative() }),
      }),
    );
    return {
      number: blockNumber,
      hash: block.block_hash,
      parentHash: block.prev_block_hash,
      timestamp: block.block_timestamp,
      miner: block.author_account_id,
      gasUsed: block.chunks_agg.gas_used,
      gasLimit: block.chunks_agg.gas_limit,
      txCount: block.transactions_agg.count,
    };
  }
}
