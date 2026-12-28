import { getChain } from "@agntn/chains";
import { z } from "zod";
import { buildQuery, normalizeBaseUrl } from "../core/client.ts";
import { ExplorerError, UnsupportedChainError, UnsupportedOperationError } from "../core/errors.ts";
import { Provider } from "../core/provider.ts";
import { formatWei, historyPage } from "../core/types.ts";
import type {
  Balance,
  ChainKey,
  ProviderCapabilities,
  ProviderConfig,
  Transaction,
  TxHistoryOptions,
} from "../core/types.ts";

const PAGE_SIZE = 100;
const MAX_ROWS = 1000;
/** Without this header even the fee comes back as a floating point number. */
const headers = { Accept: "application/json;money-format=long" };
const amount = z.union([z.int().nonnegative(), z.string().regex(/^\d+$/)]);
const payment = z.looseObject({ assetId: z.string().nullish(), amount });
const transaction = z.looseObject({
  id: z.string().min(1),
  height: z.int().positive(),
  timestamp: z.iso.datetime(),
  type: z.int().positive(),
  applicationStatus: z.enum(["succeeded", "script_execution_failed"]),
  sender: z.string().optional(),
  recipient: z.string().optional(),
  dApp: z.string().optional(),
  call: z.object({ function: z.string().optional() }).loose().nullish(),
  fee: amount,
  feeAsset: z.string().nullish(),
  feeAssetId: z.string().nullish(),
  assetId: z.string().nullish(),
  amount: amount.optional(),
  transfers: z.array(z.looseObject({ amount })).optional(),
  payment: z.array(payment).optional(),
});
const item = z.object({ __type: z.literal("transaction"), data: transaction });
const list = z.object({
  __type: z.literal("list"),
  data: z.array(item),
  isLastPage: z.boolean(),
  lastCursor: z.string().nullish(),
});
type ReadonlyFields<T> = T extends object ? { readonly [K in keyof T]: ReadonlyFields<T[K]> } : T;
type WavesTransaction = ReadonlyFields<z.infer<typeof transaction>>;

function assertChain(chain: ChainKey): void {
  if (chain !== "waves") throw new UnsupportedChainError(chain, Waves.key);
}

function native(asset: string | null | undefined): boolean {
  return asset === null || asset === undefined || asset === "WAVES";
}

function transferValue(tx: WavesTransaction): string {
  if (!native(tx.assetId)) return "0";
  if (tx.type === 11 && tx.transfers)
    return String(tx.transfers.reduce((sum, transfer) => sum + BigInt(transfer.amount), 0n));
  if (tx.amount === undefined) throw new ExplorerError("Waves transfer has no amount", Waves.key);
  return String(tx.amount);
}

function nativeValue(tx: WavesTransaction): string {
  if (tx.applicationStatus !== "succeeded") return "0";
  if (tx.type === 16 && tx.payment)
    return String(
      tx.payment.reduce((sum, p) => (native(p.assetId) ? sum + BigInt(p.amount) : sum), 0n),
    );
  return [1, 2, 4, 11].includes(tx.type) ? transferValue(tx) : "0";
}

function mapTransaction(tx: WavesTransaction): Transaction {
  const value = nativeValue(tx);
  return {
    hash: tx.id,
    blockNumber: tx.height,
    timestamp: tx.timestamp,
    from: tx.sender ?? "",
    to: tx.recipient ?? tx.dApp ?? null,
    value,
    valueFormatted: formatWei(value, 8),
    ...(native(tx.feeAssetId ?? tx.feeAsset) && { fee: String(tx.fee) }),
    status: tx.applicationStatus === "succeeded" ? "success" : "failed",
    isContractInteraction: tx.type === 16,
    functionName: tx.call?.function,
    tokenTransfers: [],
    raw: tx,
  };
}

export class Waves extends Provider {
  static readonly key = "waves";
  private readonly url: string;

  constructor(config: Readonly<ProviderConfig>) {
    super(config);
    this.url = `${normalizeBaseUrl(config.baseUrl ?? "https://api.wavesplatform.com/v0")}/transactions/all`;
  }

  get capabilities(): ProviderCapabilities {
    return {
      balances: false,
      txHistory: true,
      txDetail: true,
      utxos: false,
      pubkeys: false,
      contractInfo: false,
      tokenBalances: false,
      tokenTransfers: false,
      gasData: false,
      blockInfo: false,
    };
  }

  async getBalance(_address: string, chain: ChainKey = "waves"): Promise<Balance> {
    assertChain(chain);
    throw new UnsupportedOperationError("getBalance", this.name);
  }

  override async getTxDetail(hash: string, chain: ChainKey = "waves"): Promise<Transaction> {
    assertChain(chain);
    try {
      getChain(chain).assertTxid(hash);
    } catch {
      throw new ExplorerError("Invalid Waves txid", this.name);
    }
    const result = item.safeParse(
      await this.getJSON(`${this.url}/${encodeURIComponent(hash)}`, { headers }),
    );
    if (!result.success || result.data.data.id !== hash)
      throw new ExplorerError(
        "Waves Data Service did not return the requested transaction",
        this.name,
      );
    return mapTransaction(result.data.data);
  }

  private async senderPage(
    sender: string,
    query: Readonly<{ after?: string; sort: string; limit: number }>,
  ) {
    const url = this.url + buildQuery({ sender, ...query });
    const result = list.safeParse(await this.getJSON(url, { headers }));
    if (
      !result.success ||
      result.data.data.length > query.limit ||
      result.data.data.some((row) => row.data.sender !== sender)
    )
      throw new ExplorerError("Unexpected Waves sender history", this.name);
    return result.data;
  }

  async getTxHistory(
    address: string,
    chain: ChainKey = "waves",
    options: Readonly<TxHistoryOptions> = {},
  ): Promise<Transaction[]> {
    assertChain(chain);
    try {
      getChain(chain).assertAddress(address);
    } catch {
      throw new ExplorerError("Invalid Waves sender address", this.name);
    }
    if (options.startBlock !== undefined || options.endBlock !== undefined)
      throw new ExplorerError("Waves sender history takes no block bounds", this.name);
    const { offset, limit } = historyPage(options, { maxRows: MAX_ROWS, provider: this.name });
    return this.sent(address, { offset, limit, sort: options.sort ?? "desc" });
  }

  private async sent(
    sender: string,
    window: Readonly<{ offset: number; limit: number; sort: string }>,
  ): Promise<Transaction[]> {
    const rows: Transaction[] = [];
    let skip = window.offset;
    let after: string | undefined;
    for (let count = 0; count < MAX_ROWS / PAGE_SIZE; count++) {
      const limit = Math.min(PAGE_SIZE, skip + window.limit - rows.length);
      const page = await this.senderPage(sender, { after, limit, sort: window.sort });
      for (const row of page.data) {
        if (skip > 0) skip--;
        else rows.push(mapTransaction(row.data));
      }
      if (page.isLastPage || rows.length === window.limit) return rows;
      if (!page.lastCursor || after === page.lastCursor) break;
      after = page.lastCursor;
    }
    throw new ExplorerError("Waves sender history stopped before the requested page", this.name);
  }
}
