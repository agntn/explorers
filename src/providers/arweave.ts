import { z } from "zod";
import { Provider } from "../core/provider.ts";
import { ARWEAVE_GATEWAY_URL } from "../core/endpoints.ts";
import { normalizeBaseUrl } from "../core/client.ts";
import { ExplorerError, NotFoundError, UnsupportedChainError } from "../core/errors.ts";
import { formatWei, toTimestamp } from "../core/types.ts";
import type {
  Balance,
  BlockInfo,
  ChainKey,
  ProviderCapabilities,
  ProviderConfig,
  Transaction,
  TxHistoryOptions,
} from "../core/types.ts";

const TX_FIELDS = `id owner { address } recipient quantity { winston } fee { winston }
  block { height timestamp } bundledIn { id } data { size type } tags { name value }`;
const MAX_WINDOW = 1000;

function transactionSchema() {
  const amount = z.object({ winston: z.string().regex(/^\d+$/) });
  return z.object({
    id: z.string().min(1),
    owner: z.object({ address: z.string() }),
    recipient: z.string(),
    quantity: amount,
    fee: amount,
    block: z
      .object({
        height: z.number().int().nonnegative(),
        timestamp: z.number().int().nonnegative().max(8_640_000_000_000),
      })
      .nullable(),
    bundledIn: z.object({ id: z.string() }).nullable(),
    data: z.object({ size: z.string().nullable(), type: z.string().nullable() }),
    tags: z.array(z.object({ name: z.string(), value: z.string() })),
  });
}

type IndexedTransaction = z.infer<ReturnType<typeof transactionSchema>>;

function assertChain(chain: ChainKey, provider: string): void {
  if (chain !== "arweave") throw new UnsupportedChainError(chain, provider);
}

function assertIdentifier(value: string, provider: string): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new ExplorerError(
      "Expected an Arweave address or transaction ID with 43 characters",
      provider,
    );
  }
}

/* arweave.net leaves `bundledIn.id` empty on every row, so a data item shows only by its zero fee. */
/* oxlint-disable-next-line typescript/prefer-readonly-parameter-types */
function paysOwnFee(tx: IndexedTransaction): boolean {
  return !tx.bundledIn?.id && tx.fee.winston !== "0";
}

/* oxlint-disable-next-line typescript/prefer-readonly-parameter-types */
function mapTransaction(tx: IndexedTransaction): Transaction {
  return {
    hash: tx.id,
    from: tx.owner.address,
    to: tx.recipient,
    value: tx.quantity.winston,
    valueFormatted: formatWei(tx.quantity.winston, 12),
    ...(paysOwnFee(tx) ? { fee: tx.fee.winston } : {}),
    blockNumber: tx.block?.height ?? 0,
    ...(tx.block === null ? {} : { timestamp: toTimestamp(tx.block.timestamp) }),
    status: tx.block === null ? "pending" : "success",
    isContractInteraction: false,
    tokenTransfers: [],
    raw: { ...tx },
  };
}

function validInteger(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function historyWindow(options: Readonly<TxHistoryOptions>, provider: string) {
  const limit = options.limit ?? 100;
  const page = options.page ?? 1;
  if (!validInteger(limit, 1, 100) || !validInteger(page, 1, Math.floor(MAX_WINDOW / limit))) {
    throw new ExplorerError(
      "Arweave history requires limit from 1 to 100 and page * limit <= 1000",
      provider,
    );
  }
  assertBlockBounds(options, provider);
  return { limit, count: page * limit, offset: (page - 1) * limit };
}

function assertBlockBounds(options: Readonly<TxHistoryOptions>, provider: string): void {
  for (const height of [options.startBlock, options.endBlock]) {
    if (height !== undefined && !validInteger(height, 0, 2_147_483_647)) {
      throw new ExplorerError(
        "Arweave block bounds must be nonnegative GraphQL Int values",
        provider,
      );
    }
  }
  if (
    options.startBlock !== undefined &&
    options.endBlock !== undefined &&
    options.startBlock > options.endBlock
  ) {
    throw new ExplorerError("Arweave startBlock must not exceed endBlock", provider);
  }
}

/* The gateway answers an empty tag name or value list with no rows, like an empty history. */
function assertTagFilters(options: Readonly<TxHistoryOptions>, provider: string): void {
  const filters = z
    .array(z.object({ name: z.string().min(1), values: z.array(z.string()).min(1) }).strict())
    .optional();
  if (!filters.safeParse(options.tags).success) {
    throw new ExplorerError(
      "Arweave tag filters need a name and at least one value each, as { name, values }",
      provider,
    );
  }
}

/** arweave.net: balances and blocks over gateway REST, transactions from its GraphQL index. */
export class Arweave extends Provider {
  static readonly key: string = "arweave";
  protected static readonly gateway: string = ARWEAVE_GATEWAY_URL;
  private readonly base: string;
  private readonly endpoint: string;

  constructor(config: Readonly<ProviderConfig> = {}) {
    super(config);
    this.base = normalizeBaseUrl(config.baseUrl ?? (this.constructor as typeof Arweave).gateway);
    this.endpoint = `${this.base}/graphql`;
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
      txHistoryTags: true,
    };
  }

  async getBalance(address: string, chain: ChainKey = "arweave"): Promise<Balance> {
    assertChain(chain, this.name);
    assertIdentifier(address, this.name);
    const raw = await this.getJSON<unknown>(`${this.base}/wallet/${address}/balance`);
    /** Integers served as text pass through the shared lossless JSON parser. */
    const parsed = z
      .union([z.string().regex(/^\d+$/), z.number().int().nonnegative().safe()])
      .safeParse(raw);
    if (!parsed.success) throw new ExplorerError("Invalid Arweave balance response", this.name);
    const balance = String(parsed.data);
    return {
      address,
      chain,
      fetchedAt: new Date().toISOString(),
      blockNumber: null,
      blockHash: null,
      balance,
      balanceFormatted: formatWei(balance, 12),
      symbol: "AR",
    };
  }

  override async getBlockInfo(
    blockNumber: number,
    chain: ChainKey = "arweave",
  ): Promise<BlockInfo> {
    assertChain(chain, this.name);
    if (!validInteger(blockNumber, 0, Number.MAX_SAFE_INTEGER))
      throw new ExplorerError("Arweave block number must be a nonnegative safe integer", this.name);
    const raw = await this.getJSON<unknown>(`${this.base}/block/height/${blockNumber}`);
    const parsed = z
      .object({
        height: z.literal(blockNumber),
        indep_hash: z.string().min(1),
        previous_block: z.string(),
        timestamp: z.number().int().nonnegative().max(8_640_000_000_000),
        reward_addr: z.string().min(1),
        txs: z.array(z.string()),
      })
      .safeParse(raw);
    if (!parsed.success) throw new ExplorerError("Invalid Arweave block response", this.name);
    const block = parsed.data;
    return {
      number: block.height,
      hash: block.indep_hash,
      parentHash: block.previous_block,
      timestamp: new Date(block.timestamp * 1000).toISOString(),
      miner: block.reward_addr,
      /** Arweave has no gas; retain the existing non-EVM BlockInfo convention. */
      gasUsed: "0",
      gasLimit: "0",
      txCount: block.txs.length,
    };
  }

  private async query<T>(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    /* oxlint-disable-next-line typescript/prefer-readonly-parameter-types */
    schema: z.ZodType<T>,
  ): Promise<T> {
    const raw = await this.postJSON<unknown>(this.endpoint, { query, variables });
    const parsed = z
      .object({
        data: schema.nullish(),
        errors: z.array(z.object({ message: z.string() })).optional(),
      })
      .safeParse(raw);
    if (!parsed.success) throw new ExplorerError("Invalid Arweave GraphQL response", this.name);
    if (parsed.data.errors?.length) {
      throw new ExplorerError(
        `Arweave GraphQL: ${parsed.data.errors.map((error) => error.message).join("; ")}`,
        this.name,
      );
    }
    if (parsed.data.data === null || parsed.data.data === undefined)
      throw new ExplorerError("Missing Arweave GraphQL data", this.name);
    return parsed.data.data;
  }

  override async getTxDetail(hash: string, chain: ChainKey = "arweave"): Promise<Transaction> {
    assertChain(chain, this.name);
    assertIdentifier(hash, this.name);
    const { transaction } = await this.query(
      `query ($id: ID!) { transaction(id: $id) { ${TX_FIELDS} } }`,
      { id: hash },
      z.object({ transaction: transactionSchema().nullable() }),
    );
    if (transaction === null) throw new NotFoundError(`transaction ${hash}`, this.name);
    return mapTransaction(transaction);
  }

  /**
   * GraphQL combines owners and recipients with AND, so read each direction separately.
   * @param {string} address - Address to match.
   * @param {"owners" | "recipients"} direction - Indexed address field.
   * @param window - Rows needed before merging and the filters shared by both directions.
   * @returns {Promise<IndexedTransaction[]>} Rows from one direction.
   */
  private async historyDirection(
    address: string,
    direction: "owners" | "recipients",
    window: Readonly<{ count: number; options: Readonly<TxHistoryOptions> }>,
  ): Promise<IndexedTransaction[]> {
    const { count, options } = window;
    const result: IndexedTransaction[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    while (result.length < count) {
      const { transactions } = await this.query(
        `query ($addresses: [String!]!, $first: Int!, $after: String, $sort: SortOrder!, $block: BlockFilter, $tags: [TagFilter!]) {
          transactions(${direction}: $addresses, first: $first, after: $after, sort: $sort, block: $block, tags: $tags) {
            pageInfo { hasNextPage } edges { cursor node { ${TX_FIELDS} } }
          }
        }`,
        {
          addresses: [address],
          first: Math.min(100, count - result.length),
          after,
          sort: options.sort === "asc" ? "HEIGHT_ASC" : "HEIGHT_DESC",
          block: { min: options.startBlock, max: options.endBlock },
          tags: options.tags,
        },
        z.object({
          transactions: z.object({
            pageInfo: z.object({ hasNextPage: z.boolean() }),
            edges: z
              .array(z.object({ cursor: z.string().min(1), node: transactionSchema() }))
              .max(100),
          }),
        }),
      );
      result.push(...transactions.edges.map((edge) => edge.node));
      if (!transactions.pageInfo.hasNextPage) break;
      const cursor = transactions.edges.at(-1)?.cursor;
      if (!cursor || seen.has(cursor))
        throw new ExplorerError("Arweave history cursor did not advance", this.name);
      seen.add(cursor);
      after = cursor;
    }
    return result.slice(0, count);
  }

  async getTxHistory(
    address: string,
    chain: ChainKey = "arweave",
    options: Readonly<TxHistoryOptions> = {},
  ): Promise<Transaction[]> {
    assertChain(chain, this.name);
    assertIdentifier(address, this.name);
    const { count, offset, limit } = historyWindow(options, this.name);
    const window = { count, options };
    assertTagFilters(options, this.name);
    const [sent, received] = await Promise.all([
      this.historyDirection(address, "owners", window),
      this.historyDirection(address, "recipients", window),
    ]);
    const unique = new Map([...sent, ...received].map((tx) => [tx.id, tx]));
    const order = options.sort === "asc" ? 1 : -1;
    return [...unique.values()]
      .sort(
        (a, b) =>
          order *
          ((a.block?.height ?? Number.MAX_SAFE_INTEGER) -
            (b.block?.height ?? Number.MAX_SAFE_INTEGER)),
      )
      .slice(offset, offset + limit)
      .map(mapTransaction);
  }
}
