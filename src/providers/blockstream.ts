/**
 * Blockstream provider for Bitcoin.
 *
 * Public API, no key needed. The service exposes balances, transactions and blocks through the
 * Esplora wire format at blockstream.info.
 *
 * https://github.com/Blockstream/esplora/blob/master/API.md
 */

import { create as createChain } from "@agntn/chains";
import { UnsupportedChainError } from "../core/errors.ts";
import { assertSafePathSegment } from "../core/path-safety.ts";
import { Provider } from "../core/provider.ts";
import { collectInscriptions, collectOpReturns } from "../core/script.ts";
import { normalizeBaseUrl } from "../core/client.ts";
import { formatWei } from "../core/types.ts";
import {
  esploraFeedAddress,
  getEsploraAddressHistory,
  getEsploraBlock,
  getEsploraOutspends,
  getEsploraPubkey,
  getEsploraTxHex,
  getEsploraUtxos,
  selectEsploraRecipientOutput,
} from "../core/esplora.ts";
import type {
  EsploraAddressStats,
  EsploraBlock,
  EsploraKeyTransaction,
  EsploraOutspend,
  EsploraOutspendTransaction,
  EsploraUnspentOutput,
} from "../core/esplora.ts";
import type {
  Balance,
  BlockInfo,
  ChainKey,
  Outspend,
  ProviderCapabilities,
  ProviderConfig,
  PubkeyReveal,
  TokenTransfer,
  Transaction,
  TxHistoryOptions,
  TxStatus,
  Utxo,
} from "../core/types.ts";

const DEFAULT_BASE = "https://blockstream.info";

interface EsploraAddressSummary {
  readonly mempool_stats?: {
    readonly funded_txo_sum: number | string;
    readonly spent_txo_sum: number | string;
  };
  readonly chain_stats: {
    readonly funded_txo_sum: number | string;
    readonly spent_txo_sum: number | string;
  };
}

interface EsploraAddressTx {
  readonly txid: string;
  readonly vin: ReadonlyArray<{
    readonly prevout: {
      readonly scriptpubkey_address?: string;
      readonly value: number;
    } | null;
    readonly witness?: readonly string[];
  }>;
  readonly vout: ReadonlyArray<{
    readonly scriptpubkey?: string;
    readonly scriptpubkey_address?: string;
    readonly scriptpubkey_type: string;
    readonly value: number;
  }>;
  readonly fee: number;
  readonly status: {
    readonly confirmed: boolean;
    readonly block_height?: number;
    readonly block_time?: number;
  };
}

/* Convert satoshis to BTC without crossing the floating-point boundary. */
function satToBitcoin(satoshis: number | string | bigint): string {
  return formatWei(String(satoshis), 8);
}

function transactionTimestamp(status: Readonly<EsploraAddressTx["status"]>): string | undefined {
  return status.block_time ? new Date(status.block_time * 1000).toISOString() : undefined;
}

function addressTotals(
  raw: Readonly<EsploraAddressTx>,
  address: string,
): { in: number; out: number } {
  const feedAddress = esploraFeedAddress(address);
  const totalIn = raw.vin
    .filter((input) => input.prevout?.scriptpubkey_address === feedAddress)
    .reduce((sum, input) => sum + (input.prevout?.value ?? 0), 0);
  const totalOut = raw.vout
    .filter((output) => output.scriptpubkey_address === feedAddress)
    .reduce((sum, output) => sum + output.value, 0);
  return { in: totalIn, out: totalOut };
}

function sendingAddressParties(
  raw: Readonly<EsploraAddressTx>,
  address: string,
): { readonly from: string; readonly to: string } {
  const feedAddress = esploraFeedAddress(address);
  const recipient = selectEsploraRecipientOutput(raw.vout, feedAddress).address;
  return {
    from: address,
    to: recipient === null || recipient === feedAddress ? address : recipient,
  };
}

function addressParties(
  raw: Readonly<EsploraAddressTx>,
  address: string,
  isSend: boolean,
): { readonly from: string; readonly to: string } {
  if (isSend) return sendingAddressParties(raw, address);
  return { from: raw.vin[0]?.prevout?.scriptpubkey_address ?? "unknown", to: address };
}

function mapAddressTx(raw: Readonly<EsploraAddressTx>, address: string): Transaction {
  const totals = addressTotals(raw, address);
  const netSatoshis = totals.out - totals.in;
  const isSend = totals.in > 0;
  const transferredSatoshis = isSend ? Math.max(0, Math.abs(netSatoshis) - raw.fee) : netSatoshis;
  const { from, to } = addressParties(raw, address, isSend);

  return {
    hash: raw.txid,
    blockNumber: raw.status.block_height ?? 0,
    timestamp: transactionTimestamp(raw.status),
    from,
    to,
    value: transferredSatoshis.toString(),
    valueFormatted: satToBitcoin(transferredSatoshis),
    fee: raw.fee.toString(),
    status: (raw.status.confirmed ? "success" : "pending") as TxStatus,
    isContractInteraction: false,
    tokenTransfers: [] as TokenTransfer[],
    opReturn: collectOpReturns(raw.vout.map((output) => output.scriptpubkey)),
    raw: raw as unknown as Record<string, unknown>,
  };
}

export class Blockstream extends Provider {
  static readonly key = "blockstream";

  private readonly baseUrl: string;
  private readonly defaultChain: ChainKey;

  constructor(config: Readonly<ProviderConfig>) {
    super(config);
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? DEFAULT_BASE);
    this.defaultChain = config.defaultChain ?? "bitcoin";
  }

  get capabilities(): ProviderCapabilities {
    return {
      balances: true,
      txHistory: true,
      txDetail: true,
      outspends: true,
      txHex: true,
      utxos: true,
      pubkeys: true,
      contractInfo: false,
      tokenBalances: false,
      tokenTransfers: false,
      gasData: false,
      blockInfo: true,
    };
  }

  private api<T>(chain: ChainKey, path: string): Promise<T> {
    if (chain !== "bitcoin") throw new UnsupportedChainError(chain, "blockstream");
    return this.getJSON<T>(`${this.baseUrl}${path}`);
  }

  async getBalance(address: string, chain?: ChainKey): Promise<Balance> {
    const selectedChain = chain ?? this.defaultChain;
    assertSafePathSegment(address, "address");
    const data = await this.api<EsploraAddressSummary>(
      selectedChain,
      `/api/address/${encodeURIComponent(address)}`,
    );
    const fundedSatoshis = BigInt(data.chain_stats.funded_txo_sum);
    const spentSatoshis = BigInt(data.chain_stats.spent_txo_sum);
    const balanceSatoshis = fundedSatoshis - spentSatoshis;

    const unconfirmed = data.mempool_stats
      ? BigInt(data.mempool_stats.funded_txo_sum) - BigInt(data.mempool_stats.spent_txo_sum)
      : undefined;

    return this.snapshotBalance({
      ...(unconfirmed === undefined ? {} : { unconfirmed: unconfirmed.toString() }),
      address,
      chain: selectedChain,
      balance: balanceSatoshis.toString(),
      balanceFormatted: satToBitcoin(balanceSatoshis),
      funded: fundedSatoshis.toString(),
      spent: spentSatoshis.toString(),
      symbol: createChain(selectedChain).symbol,
    });
  }

  async getTxHistory(
    address: string,
    chain?: ChainKey,
    options?: Readonly<TxHistoryOptions>,
  ): Promise<Transaction[]> {
    const selectedChain = chain ?? this.defaultChain;
    const transactions = await getEsploraAddressHistory(
      address,
      { options, provider: this.name },
      async (path) => this.api<EsploraAddressTx[]>(selectedChain, path),
    );

    return transactions.map((transaction) => mapAddressTx(transaction, address));
  }

  override async getUtxos(address: string, chain?: ChainKey): Promise<Utxo[]> {
    const selectedChain = chain ?? this.defaultChain;
    return getEsploraUtxos(address, async (path) =>
      this.api<EsploraUnspentOutput[]>(selectedChain, path),
    );
  }

  override async getPubkey(address: string, chain?: ChainKey): Promise<PubkeyReveal> {
    const selectedChain = chain ?? this.defaultChain;
    const reveal = await getEsploraPubkey(address, {
      fetchStats: async () =>
        this.api<EsploraAddressStats>(selectedChain, `/api/address/${encodeURIComponent(address)}`),
      fetchPage: async (path) => this.api<EsploraKeyTransaction[]>(selectedChain, path),
    });
    return { ...reveal, chain: selectedChain };
  }

  override async getTxDetail(hash: string, chain?: ChainKey): Promise<Transaction> {
    const selectedChain = chain ?? this.defaultChain;
    assertSafePathSegment(hash, "tx hash");
    const transaction = await this.api<EsploraAddressTx>(
      selectedChain,
      `/api/tx/${encodeURIComponent(hash)}`,
    );
    const output = selectEsploraRecipientOutput(transaction.vout);

    return {
      hash: transaction.txid,
      blockNumber: transaction.status.block_height ?? 0,
      timestamp: transactionTimestamp(transaction.status),
      from: transaction.vin[0]?.prevout?.scriptpubkey_address ?? "unknown",
      to: output.address,
      value: output.value.toString(),
      valueFormatted: satToBitcoin(output.value),
      fee: transaction.fee.toString(),
      status: (transaction.status.confirmed ? "success" : "pending") as TxStatus,
      isContractInteraction: false,
      tokenTransfers: [],
      opReturn: collectOpReturns(transaction.vout.map((output) => output.scriptpubkey)),
      inscriptions: collectInscriptions(transaction.vin.map((input) => input.witness)),
      raw: transaction as unknown as Record<string, unknown>,
    };
  }

  override async getOutspends(hash: string, chain?: ChainKey): Promise<Outspend[]> {
    const selectedChain = chain ?? this.defaultChain;
    return getEsploraOutspends(hash, {
      transaction: async (path) => this.api<EsploraOutspendTransaction>(selectedChain, path),
      outspends: async (path) => this.api<EsploraOutspend[]>(selectedChain, path),
    });
  }

  override async getTxHex(hash: string, chain?: ChainKey): Promise<string> {
    const selectedChain = chain ?? this.defaultChain;
    if (selectedChain !== "bitcoin") throw new UnsupportedChainError(selectedChain, "blockstream");
    return getEsploraTxHex(hash, async (path) => this.getText(`${this.baseUrl}${path}`), this.name);
  }

  override async getBlockInfo(blockNumber: number, chain?: ChainKey): Promise<BlockInfo> {
    const selectedChain = chain ?? this.defaultChain;
    return getEsploraBlock(blockNumber, this.name, async (path) =>
      this.api<EsploraBlock[]>(selectedChain, path),
    );
  }
}
