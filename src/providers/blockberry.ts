/**
 * Blockberry provider — indexed Sui data used by the Suiscan explorer.
 *
 * https://docs.blockberry.one/reference/sui-quickstart
 */

import type {
  Balance,
  ChainKey,
  ProviderCapabilities,
  ProviderConfig,
  Transaction,
  TxHistoryOptions,
  TxStatus,
} from "../core/types.ts";
import { Provider } from "../core/provider.ts";
import { normalizeBaseUrl, buildQuery } from "../core/client.ts";
import { AuthError, ExplorerError, UnsupportedChainError } from "../core/errors.ts";
import { assertSafePathSegment } from "../core/path-safety.ts";
import { clampMaxResults, formatWei, historyPage } from "../core/types.ts";

const DEFAULT_BASE = "https://api.blockberry.one/sui";
const SUI_COIN_TYPE = "0x2::sui::SUI";
const ACTIVITY_PAGE_SIZE = 50;

/** A history read walks at most this many rows, 20 `nextCursor` pages, to reach its page. */
const HISTORY_ROWS = 1000;

interface BlockberryBalance {
  readonly coinType: string;
  readonly coinSymbol: string;
  readonly balance: string | number;
  readonly decimals: number;
}

interface BlockberryActivity {
  readonly activityType: readonly string[];
  readonly activityWith?: ReadonlyArray<{
    readonly objectType: string;
    readonly id: string;
  }>;
  readonly timestamp: number;
  readonly digest: string;
  readonly txStatus: "SUCCESS" | "FAILURE" | "ABORT";
  readonly gasFee: string | number;
}

interface BlockberryActivityPage {
  readonly content: readonly BlockberryActivity[];
  readonly nextCursor?: string;
}

function mapActivity(raw: Readonly<BlockberryActivity>): Transaction {
  const counterparty = raw.activityWith?.find((item) => item.objectType === "ACCOUNT")?.id;
  return {
    hash: raw.digest,
    blockNumber: 0,
    timestamp: new Date(raw.timestamp).toISOString(),
    from: counterparty ?? "",
    to: null,
    value: "0",
    valueFormatted: "0",
    fee: String(raw.gasFee),
    status: (raw.txStatus === "SUCCESS" ? "success" : "failed") as TxStatus,
    isContractInteraction: raw.activityType.some((type) => type !== "TRANSFER"),
    tokenTransfers: [],
    raw: raw as unknown as Record<string, unknown>,
  };
}

/**
 * Blockberry sorts account activity both ways, but an activity row names no checkpoint to bound.
 *
 * @param {Readonly<TxHistoryOptions>} options - The caller's order and block bounds.
 * @returns {"ASC" | "DESC"} The `orderBy` value for every activity page.
 */
function activityOrder(options: Readonly<TxHistoryOptions> = {}): "ASC" | "DESC" {
  if (options.startBlock !== undefined || options.endBlock !== undefined) {
    throw new ExplorerError(
      "Blockberry account activity carries no checkpoint, so startBlock and endBlock are refused",
      Blockberry.key,
    );
  }
  return options.sort === "asc" ? "ASC" : "DESC";
}

async function collectActivities(
  limit: number,
  readPage: (size: number, nextCursor: string | undefined) => Promise<BlockberryActivityPage>,
): Promise<BlockberryActivity[]> {
  const activities: BlockberryActivity[] = [];
  const pageLimit = Math.ceil(limit / ACTIVITY_PAGE_SIZE);
  let nextCursor: string | undefined;

  for (let fetches = 0; fetches < pageLimit && activities.length < limit; fetches++) {
    const size = Math.min(ACTIVITY_PAGE_SIZE, limit - activities.length);
    const page = await readPage(size, nextCursor);
    activities.push(...page.content.slice(0, size));
    if (page.content.length < size || !page.nextCursor || page.nextCursor === nextCursor) break;
    nextCursor = page.nextCursor;
  }

  return activities;
}

export class Blockberry extends Provider {
  static readonly key = "blockberry";

  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: Readonly<ProviderConfig>) {
    super(config);
    const apiKey = config.apiKey ?? process.env.BLOCKBERRY_API_KEY ?? "";
    if (!apiKey) {
      throw new AuthError("blockberry", "Set BLOCKBERRY_API_KEY or pass apiKey in config");
    }
    this.apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? DEFAULT_BASE);
  }
  get capabilities(): ProviderCapabilities {
    return {
      balances: true,
      txHistory: true,
      txDetail: false,
      utxos: false,
      pubkeys: false,
      contractInfo: false,
      tokenBalances: false,
      tokenTransfers: false,
      gasData: false,
      blockInfo: false,
    };
  }

  private api<T>(path: string): Promise<T> {
    return this.getJSON<T>(`${this.baseUrl}${path}`, {
      headers: { "x-api-key": this.apiKey },
    });
  }

  async getBalance(address: string, chain?: ChainKey): Promise<Balance> {
    const c = chain ?? "sui";
    if (c !== "sui") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(address, "address");

    const balances = await this.api<BlockberryBalance[]>(
      `/v1/accounts/${encodeURIComponent(address)}/balance`,
    );
    const sui = balances.find(
      (balance) => balance.coinType === SUI_COIN_TYPE || balance.coinSymbol === "SUI",
    );
    const balance = String(sui?.balance ?? 0);
    const decimals = sui?.decimals ?? 9;
    return this.snapshotBalance({
      address,
      chain: "sui",
      balance,
      balanceFormatted: formatWei(balance, decimals),
      symbol: "SUI",
    });
  }

  async getTxHistory(
    address: string,
    chain?: ChainKey,
    options?: Readonly<TxHistoryOptions>,
  ): Promise<Transaction[]> {
    const c = chain ?? "sui";
    if (c !== "sui") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(address, "address");
    const orderBy = activityOrder(options);

    const { limit, offset } = historyPage(
      { ...options, limit: options?.limit ? clampMaxResults(options.limit) : ACTIVITY_PAGE_SIZE },
      { maxRows: HISTORY_ROWS, provider: this.name },
    );
    const activities = await collectActivities(offset + limit, (size, nextCursor) => {
      const query = buildQuery({
        actionType: "ALL",
        nextCursor,
        size,
        orderBy,
      });
      return this.api<BlockberryActivityPage>(
        `/v1/accounts/${encodeURIComponent(address)}/activity${query}`,
      );
    });

    return activities.slice(offset).map(mapActivity);
  }
}
