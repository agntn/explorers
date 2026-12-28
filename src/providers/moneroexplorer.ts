import { z } from "zod";
import { normalizeBaseUrl } from "../core/client.ts";
import {
  ExplorerError,
  NotFoundError,
  UnsupportedChainError,
  UnsupportedOperationError,
} from "../core/errors.ts";
import { Provider } from "../core/provider.ts";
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

const HASH = /^[a-f\d]{64}$/i;
const integer = z.int().nonnegative();
const responseSchema = z.object({ status: z.string(), data: z.unknown() });
const amount = z.union([integer, z.string().regex(/^\d+$/)]).transform(String);
const transaction = z.object({
  tx_hash: z.string().regex(HASH),
  block_height: integer,
  confirmations: integer,
  timestamp: integer,
  tx_fee: amount,
  coinbase: z.boolean(),
  xmr_outputs: amount,
});
const block = z.object({
  block_height: integer,
  hash: z.string().regex(HASH),
  timestamp: integer,
  size: integer,
  txs: z.array(z.unknown()),
});
const header = z.object({ prev_id: z.string().regex(HASH), nonce: integer });

function assertChain(chain: ChainKey): void {
  if (chain !== "monero") throw new UnsupportedChainError(chain, MoneroExplorer.key);
}

export class MoneroExplorer extends Provider {
  static readonly key = "moneroexplorer";
  private readonly base: string;

  constructor(config: Readonly<ProviderConfig> = {}) {
    super(config);
    this.base = normalizeBaseUrl(config.baseUrl ?? "https://moneroexplorer.org/api");
  }

  get capabilities(): ProviderCapabilities {
    return {
      balances: false,
      txHistory: false,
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

  async getBalance(_address: string, chain: ChainKey = "monero"): Promise<Balance> {
    assertChain(chain);
    throw new UnsupportedOperationError("getBalance", this.name);
  }

  async getTxHistory(
    _address: string,
    chain: ChainKey = "monero",
    _options?: Readonly<TxHistoryOptions>,
  ): Promise<Transaction[]> {
    assertChain(chain);
    throw new UnsupportedOperationError("getTxHistory", this.name);
  }

  private async read<T>(path: string, schema: Pick<z.ZodType<T>, "safeParse">): Promise<T> {
    const response = await this.getJSON<unknown>(`${this.base}/${path}`);
    const envelope = responseSchema.safeParse(response);
    if (envelope.success && envelope.data.status === "fail")
      throw new NotFoundError(path, this.name);
    if (envelope.success && envelope.data.status === "success") {
      const parsed = schema.safeParse(envelope.data.data);
      if (parsed.success) return parsed.data;
    }
    throw new ExplorerError(`Unexpected Monero Explorer response for ${path}`, this.name);
  }

  override async getTxDetail(hash: string, chain: ChainKey = "monero"): Promise<Transaction> {
    assertChain(chain);
    if (!HASH.test(hash)) throw new ExplorerError("Invalid Monero transaction hash", this.name);
    const id = hash.toLowerCase();
    const tx = await this.read(`transaction/${id}`, transaction);
    if (tx.tx_hash.toLowerCase() !== id)
      throw new ExplorerError("Monero Explorer returned a different transaction", this.name);
    return {
      hash: id,
      blockNumber: tx.block_height,
      timestamp: toTimestamp(tx.timestamp),
      from: "",
      to: null,
      value: tx.coinbase ? tx.xmr_outputs : "",
      valueFormatted: tx.coinbase ? formatWei(tx.xmr_outputs, 12) : "undisclosed",
      fee: tx.tx_fee,
      status: tx.confirmations > 0 ? "success" : "pending",
      isContractInteraction: false,
      tokenTransfers: [],
    };
  }

  override async getBlockInfo(blockNumber: number, chain: ChainKey = "monero"): Promise<BlockInfo> {
    assertChain(chain);
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0)
      throw new ExplorerError("Invalid Monero block height", this.name);
    const row = await this.read(`block/${blockNumber}`, block);
    if (row.block_height !== blockNumber)
      throw new ExplorerError("Monero Explorer returned a different block", this.name);
    /* A reorg can change the block at this height between the two reads. */
    const raw = await this.read(`rawblock/${row.hash}`, header);
    return {
      number: blockNumber,
      hash: row.hash,
      parentHash: raw.prev_id,
      timestamp: toTimestamp(row.timestamp),
      miner: "",
      txCount: row.txs.length,
      nonce: raw.nonce,
      size: row.size,
    };
  }
}
