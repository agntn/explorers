import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Provider } from "../../src/core/provider.ts";
import type { ProviderConstructor } from "../../src/core/provider.ts";
import { create, register } from "../../src/core/registry.ts";
import { builtins } from "../../src/providers/index.ts";
import type {
  ChainKey,
  ContractInfo,
  TokenBalance,
  TokenBalanceOptions,
} from "../../src/core/types.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { HAL_HEX, HAL_TXID, hexResponse } from "./tx-hex.ts";

const openConnections: Array<{ close(): Promise<void> }> = [];

// SAFETY: create() instantiates the ProviderConstructor registered for this key.
const blockscoutConstructor = (await create("blockscout")).constructor as ProviderConstructor;
const blockscoutEntry = builtins.find((entry) => entry.key === "blockscout")!;

afterEach(async () => {
  register(blockscoutConstructor, blockscoutEntry);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(openConnections.splice(0).map((connection) => connection.close()));
});

async function connectTestClient(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "explorers-test", version: "1.0.0" });
  openConnections.push(client, server);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

interface ToolContentView {
  readonly type: string;
  readonly text?: string;
}

interface ToolResultView {
  readonly content: readonly ToolContentView[];
  readonly isError: boolean;
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function parseToolResult(value: unknown): ToolResultView {
  if (typeof value !== "object" || value === null || !("content" in value)) {
    throw new TypeError("Tool returned no content array");
  }
  const contentValue = value.content;
  if (!isUnknownArray(contentValue)) throw new TypeError("Tool content is not an array");

  const content = contentValue.map((part): ToolContentView => {
    if (typeof part !== "object" || part === null || !("type" in part)) {
      throw new TypeError("Tool content item has no type");
    }
    const type = part.type;
    const text = "text" in part ? part.text : undefined;
    if (typeof type !== "string" || (text !== undefined && typeof text !== "string")) {
      throw new TypeError("Tool content item has an invalid shape");
    }
    return { type, text };
  });
  return { content, isError: "isError" in value && value.isError === true };
}

function textContaining(expected: string): unknown {
  return expect.stringContaining(expected);
}

function notTextContaining(expected: string): unknown {
  return expect.not.stringContaining(expected);
}

function objectWith(expected: Readonly<Record<string, unknown>>): unknown {
  return expect.objectContaining(expected);
}

function arrayWith(expected: readonly unknown[]): unknown {
  return expect.arrayContaining(expected);
}

function textMatching(expected: RegExp): unknown {
  return expect.stringMatching(expected);
}

class DisabledProvider extends Provider {
  static readonly key = "blockscout";

  override get capabilities() {
    return {
      balances: false,
      txHistory: false,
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

  override async getBalance(): Promise<never> {
    throw new Error("capability gate bypassed");
  }

  override async getTxHistory(): Promise<never> {
    throw new Error("capability gate bypassed");
  }

  override async getBlockInfo() {
    return {
      number: 1,
      hash: "0x1",
      parentHash: "0x0",
      timestamp: "2026-08-15T00:00:00.000Z",
      miner: "0x0",
      gasUsed: "0",
      gasLimit: "0",
      txCount: 0,
    };
  }
}

class ContractProvider extends DisabledProvider {
  override get capabilities() {
    return {
      balances: false,
      txHistory: false,
      txDetail: false,
      utxos: false,
      pubkeys: false,
      contractInfo: true,
      tokenBalances: false,
      tokenTransfers: false,
      gasData: false,
      blockInfo: false,
    };
  }

  override async getContractInfo(address: string): Promise<ContractInfo> {
    return {
      address,
      isVerified: true,
      abi: '[{"type":"fallback"}]',
      sourceCode: "contract Fixture {}",
    };
  }
}

const ZERO_HOLDING: TokenBalance = {
  contract: "0x0000000000000000000000000000000000000002",
  symbol: "ZERO",
  decimals: 18,
  balance: "0",
  balanceFormatted: "0",
};
const LIVE_HOLDING: TokenBalance = {
  contract: "0x0000000000000000000000000000000000000003",
  symbol: "LIVE",
  decimals: 18,
  balance: "1",
  balanceFormatted: "0.000000000000000001",
};

class TokenProvider extends DisabledProvider {
  override get capabilities() {
    return {
      balances: false,
      txHistory: false,
      txDetail: false,
      utxos: false,
      pubkeys: false,
      contractInfo: false,
      tokenBalances: true,
      tokenTransfers: false,
      gasData: false,
      blockInfo: false,
    };
  }

  override async getTokenBalances(
    _address: string,
    _chain?: ChainKey,
    options?: Readonly<TokenBalanceOptions>,
  ): Promise<TokenBalance[]> {
    const holdings = [ZERO_HOLDING, LIVE_HOLDING];
    return options?.nonZeroOnly ? holdings.filter((token) => token.balance !== "0") : holdings;
  }
}

/** Sixty live holdings, one past the fifty a call lists by default. */
const MANY_HOLDINGS: TokenBalance[] = Array.from({ length: 60 }, (_, index) => ({
  contract: `0x${(index + 16).toString(16).padStart(40, "0")}`,
  symbol: `T${index}`,
  decimals: 18,
  balance: "1",
  balanceFormatted: "0.000000000000000001",
}));

class BusyTokenProvider extends TokenProvider {
  override async getTokenBalances(): Promise<TokenBalance[]> {
    return MANY_HOLDINGS;
  }
}

const PUBKEY_ADDRESS = "1GSMG1JC9wtdSwfwApgj2xcmJPAwx7prBe";
const PUBKEY =
  "04f4d1bbd91e65e2a019566a17574e97dae908b784b388891848007e4f55d5a4649c73d25fc5ed8fd7227cab0be4e576c0c6404db5aa546286563e4be12bf33559";

/* The address counters, then the same rows for every page of the feed. */
function stubPubkeyFeed(spent: number, rows: readonly unknown[]): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(
        String(input).includes("/txs")
          ? rows
          : { chain_stats: { spent_txo_count: spent, tx_count: rows.length } },
      ),
    ),
  );
}

const PUBKEY_SPEND = {
  txid: "d".repeat(64),
  status: { confirmed: true },
  vin: [
    {
      txid: "e".repeat(64),
      prevout: {
        scriptpubkey: "76a914a9553269572a317e39f0f518cb87c1a0ee1dbae488ac",
        scriptpubkey_type: "p2pkh",
        scriptpubkey_address: PUBKEY_ADDRESS,
      },
      scriptsig_asm: `OP_PUSHBYTES_71 30440220 OP_PUSHBYTES_65 ${PUBKEY}`,
    },
  ],
  vout: [],
};

describe("Explorers MCP server", () => {
  it("keeps the unconfirmed balance delta in MCP JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          chain_stats: { funded_txo_sum: 10000, spent_txo_sum: 2000 },
          mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 6000 },
        }),
      ),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: { address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", provider: "mempool" },
      }),
    );
    expect(result.isError).toBe(false);
    const text = result.content[0]?.text;
    if (!text) throw new Error("Missing balance content");
    expect(JSON.parse(text)).toMatchObject({
      provider: "mempool",
      data: { balance: "8000", unconfirmed: "-6000" },
    });
  });

  it("tells which spend showed an address's pubkey through MCP", async () => {
    stubPubkeyFeed(1, [PUBKEY_SPEND]);
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_pubkey",
        arguments: { address: PUBKEY_ADDRESS, chain: "bitcoin" },
      }),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
      provider: "mempool",
      data: {
        address: PUBKEY_ADDRESS,
        chain: "bitcoin",
        pubkey: PUBKEY,
        source: "spend",
        txid: "d".repeat(64),
        spent: true,
      },
    });
  });

  it("lists unspent outputs with their funding block through MCP", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json([
          {
            txid: "a".repeat(64),
            vout: 1,
            value: "9007199254740993",
            status: { confirmed: true, block_height: 947_507, block_hash: "b".repeat(64) },
          },
        ]),
      ),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_utxos",
        arguments: { address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", chain: "bitcoin" },
      }),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
      provider: "mempool",
      total: 1,
      confirmed: "9007199254740993",
      pending: 0,
      data: [
        {
          txid: "a".repeat(64),
          vout: 1,
          value: "9007199254740993",
          valueFormatted: "90071992.54740993",
          confirmed: true,
          blockNumber: 947_507,
          blockHash: "b".repeat(64),
        },
      ],
    });
  });

  it("lists fifty unspent outputs unless limit says otherwise and counts every one", async () => {
    const txidOf = (index: number) => index.toString(16).padStart(64, "0");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          Array.from({ length: 60 }, (_, index) => ({
            txid: txidOf(index),
            vout: 0,
            value: 1000 + index,
            status: { confirmed: true, block_height: 947_507, block_hash: "b".repeat(64) },
          })),
        ),
      ),
    );
    const client = await connectTestClient();
    const readUtxos = async (args: Readonly<Record<string, unknown>>) => {
      const result = parseToolResult(
        await client.callTool({
          name: "explorers_utxos",
          arguments: {
            address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
            chain: "bitcoin",
            ...args,
          },
        }),
      );
      if (result.isError) return result.content[0]?.text;
      return JSON.parse(result.content[0]?.text ?? "null") as {
        total: number;
        data: { txid: string }[];
      };
    };

    const listed = await readUtxos({});
    expect(listed).toMatchObject({ provider: "mempool", total: 60 });
    expect(typeof listed === "object" && listed.data.map(({ txid }) => txid)).toEqual(
      Array.from({ length: 50 }, (_, index) => txidOf(index)),
    );
    expect(await readUtxos({ limit: 2 })).toMatchObject({
      total: 60,
      data: [{ txid: txidOf(0) }, { txid: txidOf(1) }],
    });
    expect(await readUtxos({ limit: 101 })).toMatch(/limit/);
  });

  it("pages the outputs of a transaction, on Bitcoin when no chain is named", async () => {
    const vout = Array.from({ length: 60 }, (_, index) => ({
      scriptpubkey_type: "p2pk",
      value: 1000 + index,
    }));
    const outspends = vout.map((_, index) =>
      index < 3
        ? {
            spent: true,
            txid: "c".repeat(64),
            vin: index,
            status: { confirmed: true, block_height: 9 },
          }
        : { spent: false },
    );
    const fetch = vi.fn(async (input: string | URL | Request) =>
      Response.json(String(input).endsWith("/outspends") ? outspends : { vout }),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const read = async (args: Readonly<Record<string, unknown>>) => {
      const result = parseToolResult(
        await client.callTool({
          name: "explorers_tx_outspends",
          arguments: { hash: "a".repeat(64), ...args },
        }),
      );
      if (result.isError) return result.content[0]?.text;
      return JSON.parse(result.content[0]?.text ?? "null") as {
        provider: string;
        total: number;
        spent: number;
        data: { vout: number }[];
      };
    };

    const first = await read({});
    expect(first).toMatchObject({ provider: "mempool", total: 60, spent: 3 });
    expect(typeof first === "object" && first.data.map(({ vout }) => vout)).toEqual(
      Array.from({ length: 50 }, (_, index) => index),
    );
    expect(String(fetch.mock.calls[0]?.[0])).toMatch(/^https:\/\/mempool\.space\/api\/tx\//);
    expect(await read({ limit: 2, page: 3 })).toMatchObject({
      total: 60,
      spent: 3,
      data: [{ vout: 4 }, { vout: 5 }],
    });
    expect(await read({ limit: 101 })).toMatch(/limit/);
  });

  it("adds the serialized hex only when the call asks for it, on Bitcoin when no chain is named", async () => {
    const tx = {
      txid: HAL_TXID,
      vin: [{ prevout: null, scriptsig: "", sequence: 0 }],
      vout: [{ scriptpubkey: "", scriptpubkey_type: "p2pk", value: 1_000_000_000 }],
      fee: 0,
      status: { confirmed: true, block_height: 170 },
    };
    const fetch = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith("/hex") ? hexResponse(HAL_HEX) : Response.json(tx),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const read = async (args: Readonly<Record<string, unknown>>) => {
      const result = parseToolResult(
        await client.callTool({
          name: "explorers_tx_detail",
          arguments: { hash: HAL_TXID, ...args },
        }),
      );
      expect(result.isError).toBe(false);
      return JSON.parse(result.content[0]?.text ?? "null") as {
        provider: string;
        data: { hash: string; hex?: string; raw?: unknown };
      };
    };

    const plain = await read({ chain: "bitcoin", provider: "mempool" });
    expect(plain.data).not.toHaveProperty("hex");
    expect(fetch.mock.calls.map(([input]) => String(input))).not.toContainEqual(
      expect.stringMatching(/\/hex$/),
    );

    const withHex = await read({ hex: true });
    expect(withHex).toMatchObject({ provider: "mempool", data: { hash: HAL_TXID, hex: HAL_HEX } });
    expect(withHex.data).not.toHaveProperty("raw");
    expect(fetch.mock.calls.map(([input]) => String(input))).toContain(
      `https://mempool.space/api/tx/${HAL_TXID}/hex`,
    );
  });

  it("refuses hex on a provider without it, and names the ones that have it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("no request expected");
      }),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_detail",
        arguments: { hash: HAL_TXID, provider: "blockchair", chain: "bitcoin", hex: true },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/getTxHex.*try mempool, blockstream/);
  });

  it("refuses outspends on a provider without them, and names the ones that have them", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("no request expected");
      }),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_outspends",
        arguments: { hash: "a".repeat(64), provider: "blockchair", chain: "bitcoin" },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/getOutspends.*try mempool, blockstream/);
  });

  it("refuses outspends on a chain no provider follows", async () => {
    const fetch = vi.fn(async () => {
      throw new Error("no request expected");
    });
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_outspends",
        arguments: { hash: "a".repeat(64), chain: "ethereum" },
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(
      /getOutspends.*no provider serves this read on ethereum/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("answers with compact JSON that parses to the same result", async () => {
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({ name: "explorers_providers", arguments: {} }),
    );
    const text = result.content[0]?.text;
    if (!text) throw new Error("Missing providers content");
    expect(text).not.toContain("\n");
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
    expect(JSON.parse(text)).toContainEqual(
      expect.objectContaining({ name: "mempool", chains: ["bitcoin", "litecoin", "pepecoin"] }),
    );
  });

  it("reads Decred balances through the MCP transport", async () => {
    const address = "Dcur2mcGjmENx4DhNqDctW5wJCVyT3Qeqkx";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              addrStr: address,
              balanceSat: 100000001,
              unconfirmedBalanceSat: -1,
              totalReceivedSat: 100000001,
              totalSentSat: 0,
            }),
          ),
      ),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address, chain: "dcr" } }),
    );
    expect(result.isError).toBe(false);
    const balance: unknown = JSON.parse(result.content[0]?.text ?? "null");
    expect(balance).toMatchObject({
      provider: "dcrdata",
      data: {
        chain: "decred",
        balance: "100000001",
        balanceFormatted: "1.00000001",
        unconfirmed: "-1",
        symbol: "DCR",
      },
    });
  });

  it("routes Decred history, transaction details and blocks through MCP", async () => {
    const address = "Dcur2mcGjmENx4DhNqDctW5wJCVyT3Qeqkx";
    const hash = "4b064b5a6255ed94bb9c4347e370c5ad034db4d0550e5bd6775cbed65015ebe3";
    const tx = { txid: hash, blockheight: 1000, confirmations: 1, vin: [], vout: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        const body = path.includes("/addrs/")
          ? { totalItems: 1, from: 0, to: 1, items: [tx] }
          : path.includes("/block/")
            ? [{ height: 1000, hash, previousblockhash: hash, time: 1, tx: [hash] }]
            : tx;
        return new Response(JSON.stringify(body));
      }),
    );
    const client = await connectTestClient();
    for (const [name, args, data] of [
      ["explorers_tx_history", { address, chain: "dcr", limit: 1 }, [{ hash }]],
      ["explorers_tx_detail", { hash, chain: "dcr" }, { hash, status: "success" }],
      ["explorers_block", { blockNumber: 1000, chain: "dcr" }, { number: 1000, txCount: 1 }],
    ] as const) {
      const result = parseToolResult(await client.callTool({ name, arguments: args }));
      expect(result.isError).toBe(false);
      const payload: unknown = JSON.parse(result.content[0]?.text ?? "null");
      expect(payload).toMatchObject({ provider: "dcrdata", data });
    }
  });

  it("reads Bitcoin SV through WhatsOnChain when the chain names it", async () => {
    const address = "1FeexV6bAHb8ybZjqQMjJrcCrHGW9sb6uF";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          String(input).endsWith("/unconfirmed/balance")
            ? { address, unconfirmed: -1537, error: "" }
            : { address, confirmed: 7995818934401, error: "" },
        ),
      ),
    );
    const client = await connectTestClient();
    const balance = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address, chain: "bsv" } }),
    );
    expect(balance.isError).toBe(false);
    expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
      provider: "whatsonchain",
      data: {
        chain: "bitcoinsv",
        balance: "7995818934401",
        balanceFormatted: "79958.18934401",
        unconfirmed: "-1537",
        symbol: "BSV",
      },
    });
  });

  it("reads Bitcoin Gold through Blockbook when the chain names it", async () => {
    const address = "GNiT8AiCaMYPYW9uSgmq2qUsVjNgh1kdty";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          address,
          balance: "53367161",
          totalReceived: "26621747133",
          totalSent: "26568379972",
          unconfirmedBalance: "0",
          unconfirmedTxs: 0,
          txs: 2852,
        }),
      ),
    );
    const client = await connectTestClient();
    const balance = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address, chain: "btg" } }),
    );
    expect(balance.isError).toBe(false);
    expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
      provider: "blockbook",
      data: {
        chain: "bitcoingold",
        balance: "53367161",
        balanceFormatted: "0.53367161",
        symbol: "BTG",
      },
    });
  });

  it("reads an XRP balance through XRPSCAN from the address alone", async () => {
    const address = "rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv";
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ Account: address, Balance: "21522872904801" }),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const balance = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address } }),
    );
    expect(balance.isError).toBe(false);
    expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
      provider: "xrpscan",
      data: { chain: "xrpl", balance: "21522872904801", balanceFormatted: "21522872.904801" },
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `https://api.xrpscan.com/api/v1/account/${address}`,
    );
  });

  it.each(["XbUutDsgJbf7Sjjq4omhusNtkT8ih1d7oQ", "7SQekjmcMtR25wEPPiL6m1Mb5586R5ut33"])(
    "routes Dash address %s to BlockCypher without a chain hint",
    async (address) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({
          address,
          total_received: 500_523_270,
          total_sent: 0,
          balance: 500_523_270,
          unconfirmed_balance: 0,
        }),
      );
      vi.stubGlobal("fetch", fetch);
      const client = await connectTestClient();
      const balance = parseToolResult(
        await client.callTool({ name: "explorers_balance", arguments: { address } }),
      );
      expect(balance.isError).toBe(false);
      expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
        provider: "blockcypher",
        data: { chain: "dash", symbol: "DASH", balanceFormatted: "5.0052327" },
      });
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        `https://api.blockcypher.com/v1/dash/main/addrs/${address}/balance`,
      );
    },
  );

  it("reads a Dogecoin balance through keyless BlockCypher from the address alone", async () => {
    vi.stubEnv("BLOCKCHAIR_API_KEY", "");
    const address = "DR7EKP5k7x29XWPwSPFtyJNVzuBRHhqcZh";
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        address,
        total_received: 950_419_229_744,
        total_sent: 932_743_300_000,
        balance: 17_675_929_744,
        unconfirmed_balance: 0,
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const balance = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address } }),
    );
    expect(balance.isError).toBe(false);
    expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
      provider: "blockcypher",
      data: { chain: "dogecoin", balance: "17675929744", balanceFormatted: "176.75929744" },
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `https://api.blockcypher.com/v1/doge/main/addrs/${address}/balance`,
    );
  });

  it("reads eCash history through explorer.e.cash without a Blockchair key", async () => {
    vi.stubEnv("BLOCKCHAIR_API_KEY", "");
    const address = "ecash:qq5r308v2mkh6x5mkqpr6wytszz6f9r7qcnfttev0z";
    const hash = "655732f46089de026cd29fc2dbdc017226d88510e8e0ac56162e68a8365938d2";
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: [
          {
            txHash: hash,
            blockHeight: 967_331,
            timestamp: 1_789_722_478,
            isCoinbase: false,
            stats: { satsInput: 35_403, satsOutput: 34_936, deltaSats: -35_403 },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const history = parseToolResult(
      await client.callTool({
        name: "explorers_tx_history",
        arguments: { address, limit: 1, raw: true },
      }),
    );
    expect(history.isError).toBe(false);
    expect(JSON.parse(history.content[0]?.text ?? "null")).toMatchObject({
      provider: "ecash",
      data: [{ hash, from: address, to: null, value: "34936", fee: "467", raw: { txHash: hash } }],
      pageFull: true,
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `https://explorer.e.cash/api/address/${encodeURIComponent(address)}/transactions?page=0&take=1`,
    );
  });

  it("reads Bitcoin Cash through Haskoin without a Blockchair key", async () => {
    vi.stubEnv("BLOCKCHAIR_API_KEY", "");
    const address = "bitcoincash:qzstp4swtxg40rkn0j769vta3vkwyw4jj5fmdl2vtm";
    const fetch = vi.fn(async () =>
      Response.json({
        address,
        confirmed: 7995718728451,
        unconfirmed: 0,
        utxo: 129,
        txs: 129,
        received: 7995718728451,
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const balance = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address } }),
    );
    expect(balance.isError).toBe(false);
    expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
      provider: "haskoin",
      data: {
        chain: "bitcoincash",
        balance: "7995718728451",
        balanceFormatted: "79957.18728451",
        symbol: "BCH",
      },
    });
  });

  it("reads Stellar balances and trustlines through the MCP transport", async () => {
    const address = "GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A";
    const issuer = "GDM4RQUQQUVSKQA7S6EM7XBZP3FCGH4Q7CL6TABQ7B2BEJ5ERARM2M5M";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: address,
              balances: [
                {
                  balance: "1234.5000001",
                  asset_type: "credit_alphanum4",
                  asset_code: "VELO",
                  asset_issuer: issuer,
                },
                { balance: "12.8193804", asset_type: "native" },
              ],
            }),
          ),
      ),
    );
    const client = await connectTestClient();
    const balance = parseToolResult(
      await client.callTool({ name: "explorers_balance", arguments: { address, chain: "xlm" } }),
    );
    expect(balance.isError).toBe(false);
    expect(JSON.parse(balance.content[0]?.text ?? "null")).toMatchObject({
      provider: "horizon",
      data: {
        chain: "stellar",
        balance: "128193804",
        balanceFormatted: "12.8193804",
        symbol: "XLM",
      },
    });
    const tokens = parseToolResult(
      await client.callTool({ name: "explorers_tokens", arguments: { address, chain: "stellar" } }),
    );
    expect(tokens.isError).toBe(false);
    expect(JSON.parse(tokens.content[0]?.text ?? "null")).toMatchObject({
      provider: "horizon",
      data: [{ contract: `VELO:${issuer}`, symbol: "VELO", decimals: 7, balance: "12345000001" }],
    });
  });

  it("sends the provider's transaction record only when raw is requested", async () => {
    const address = "Dcur2mcGjmENx4DhNqDctW5wJCVyT3Qeqkx";
    const hash = "4b064b5a6255ed94bb9c4347e370c5ad034db4d0550e5bd6775cbed65015ebe3";
    const tx = { txid: hash, blockheight: 1000, confirmations: 1, vin: [], vout: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        const body = path.includes("/addrs/") ? { totalItems: 1, from: 0, to: 1, items: [tx] } : tx;
        return new Response(JSON.stringify(body));
      }),
    );
    const client = await connectTestClient();
    const readData = async (
      name: string,
      args: Readonly<Record<string, unknown>>,
    ): Promise<unknown> => {
      const result = parseToolResult(await client.callTool({ name, arguments: args }));
      expect(result.isError).toBe(false);
      const payload = JSON.parse(result.content[0]?.text ?? "null") as { data: unknown };
      return payload.data;
    };

    const history = await readData("explorers_tx_history", { address, chain: "dcr", limit: 1 });
    expect(history).toEqual([objectWith({ hash, status: "success" })]);
    if (!isUnknownArray(history)) throw new TypeError("History is not an array");
    expect(history[0]).not.toHaveProperty("raw");
    const detail = await readData("explorers_tx_detail", { hash, chain: "dcr" });
    expect(detail).toEqual(objectWith({ hash }));
    expect(detail).not.toHaveProperty("raw");

    expect(
      await readData("explorers_tx_history", { address, chain: "dcr", limit: 1, raw: true }),
    ).toEqual([objectWith({ hash, raw: objectWith({ txid: hash }) })]);
    expect(await readData("explorers_tx_detail", { hash, chain: "dcr", raw: true })).toEqual(
      objectWith({ hash, raw: objectWith({ txid: hash }) }),
    );
  });

  it("sends a Haskoin transaction record as JSON when raw is requested", async () => {
    const hash = "1115debca78431eca06608f2cc96c91f136d3f62684c19a391264e3e1b7334f7";
    const tx = {
      txid: hash,
      fee: 226,
      inputs: [{ coinbase: false, value: 1000, address: null }],
      outputs: [{ address: null, value: 774 }],
      block: { height: 900_000 },
      deleted: false,
      time: 1_750_000_000,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(tx)),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_detail",
        arguments: { hash, chain: "bitcoincash", raw: true },
      }),
    );

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toMatchObject({
      provider: "haskoin",
      data: { hash, fee: "226", raw: tx },
    });
  });

  it("sends a contract's ABI and source only when each is requested", async () => {
    const address = "0x0000000000000000000000000000000000000001";
    register(ContractProvider, { chains: ["ethereum"] });
    const client = await connectTestClient();
    const readContract = async (args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const result = parseToolResult(
        await client.callTool({
          name: "explorers_contract",
          arguments: { address, chain: "ethereum", provider: ContractProvider.key, ...args },
        }),
      );
      expect(result.isError).toBe(false);
      const payload = JSON.parse(result.content[0]?.text ?? "null") as { data: unknown };
      return payload.data;
    };

    expect(await readContract({})).toEqual({ address, isVerified: true });
    expect(await readContract({ abi: true })).toEqual({
      address,
      isVerified: true,
      abi: '[{"type":"fallback"}]',
    });
    expect(await readContract({ sourceCode: true })).toEqual({
      address,
      isVerified: true,
      sourceCode: "contract Fixture {}",
    });
    expect(await readContract({ abi: true, sourceCode: true })).toEqual({
      address,
      isVerified: true,
      abi: '[{"type":"fallback"}]',
      sourceCode: "contract Fixture {}",
    });
  });

  it("drops zero token balances unless the MCP call asks to keep them", async () => {
    const address = "0x0000000000000000000000000000000000000001";
    register(TokenProvider, { chains: ["ethereum"] });
    const client = await connectTestClient();
    const readTokens = async (args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const result = parseToolResult(
        await client.callTool({
          name: "explorers_tokens",
          arguments: { address, chain: "ethereum", provider: TokenProvider.key, ...args },
        }),
      );
      expect(result.isError).toBe(false);
      const payload = JSON.parse(result.content[0]?.text ?? "null") as { data: unknown };
      return payload.data;
    };

    expect(await readTokens({})).toEqual([LIVE_HOLDING]);
    expect(await readTokens({ nonZeroOnly: true })).toEqual([LIVE_HOLDING]);
    expect(await readTokens({ nonZeroOnly: false })).toEqual([ZERO_HOLDING, LIVE_HOLDING]);
  });

  it("lists fifty holdings unless limit says otherwise and counts every one", async () => {
    const address = "0x0000000000000000000000000000000000000001";
    register(BusyTokenProvider, { chains: ["ethereum"] });
    const client = await connectTestClient();
    const readTokens = async (args: Readonly<Record<string, unknown>>) => {
      const result = parseToolResult(
        await client.callTool({
          name: "explorers_tokens",
          arguments: { address, chain: "ethereum", provider: BusyTokenProvider.key, ...args },
        }),
      );
      if (result.isError) return result.content[0]?.text;
      return JSON.parse(result.content[0]?.text ?? "null") as {
        total: number;
        data: TokenBalance[];
      };
    };

    expect(await readTokens({})).toEqual({
      provider: BusyTokenProvider.key,
      total: 60,
      data: MANY_HOLDINGS.slice(0, 50),
    });
    expect(await readTokens({ limit: 2 })).toMatchObject({
      total: 60,
      data: MANY_HOLDINGS.slice(0, 2),
    });
    expect(await readTokens({ limit: 100 })).toMatchObject({ total: 60, data: MANY_HOLDINGS });
    expect(await readTokens({ limit: 0 })).toMatchObject({
      total: 60,
      data: MANY_HOLDINGS.slice(0, 50),
    });
    expect(await readTokens({ limit: 101 })).toMatch(/limit/);
    expect(await readTokens({ limit: 1.5 })).toMatch(/limit/);
  });

  it("discovers every explorer tool and executes provider discovery", async () => {
    const client = await connectTestClient();

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      "explorers_providers",
      "explorers_balance",
      "explorers_tx_history",
      "explorers_tx_detail",
      "explorers_tx_outspends",
      "explorers_utxos",
      "explorers_pubkey",
      "explorers_contract",
      "explorers_tokens",
      "explorers_token_transfers",
      "explorers_gas",
      "explorers_block",
    ]);

    vi.stubEnv("ETHERSCAN_API_KEY", "");
    const response = parseToolResult(
      await client.callTool({ name: "explorers_providers", arguments: {} }),
    );
    expect(response.isError).not.toBe(true);
    const catalog: unknown = JSON.parse(response.content[0]?.text ?? "null");
    expect(catalog).toEqual(
      builtins.map((entry) => objectWith({ name: entry.key, chains: entry.chains })),
    );
    expect(catalog).toContainEqual({
      name: "etherscan",
      chains: arrayWith(["ethereum", "bsc"]),
      defaultUrl: "https://api.etherscan.io/v2/api",
      capabilities: objectWith({ balances: true, contractInfo: true }),
    });
    expect(catalog).toContainEqual({
      name: "aptos",
      chains: ["aptos"],
      capabilities: objectWith({ balances: false, blockInfo: false }),
    });
  });

  it("returns an MCP tool error for an unsupported provider operation", async () => {
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_block",
        arguments: { blockNumber: 1, chain: "aptos", provider: "aptos" },
      }),
    );
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textContaining(
          'Operation "getBlockInfo" not supported by aptos; no provider serves this read on aptos',
        ),
      },
    ]);
  });

  it("marks a TRONSCAN page full at the provider's limit, even on page two", async () => {
    vi.stubEnv("TRONSCAN_API_KEY", "test");
    const data = Array.from({ length: 50 }, (_, i) => ({
      hash: i.toString(16).padStart(64, "0"),
      timestamp: 1_700_000_000_000,
      block: 42,
    }));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data }));
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_history",
        arguments: {
          provider: "tronscan",
          address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
          limit: 80,
          page: 2,
        },
      }),
    );

    expect(JSON.parse(result.content[0]?.text ?? "null")).toMatchObject({
      provider: "tronscan",
      pageFull: true,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const query = new URL(String(fetch.mock.calls[0]?.[0])).searchParams;
    expect(query.get("limit")).toBe("50");
    expect(query.get("start")).toBe("50");
  });

  it("filters Arweave history by tags through MCP", async () => {
    const address = "FPjbN_btYKzcf8QASjs30v5C0FPv7XpwKXENBW8dqVw";
    const tags = [{ name: "Content-Type", values: ["text/plain"] }];
    const sent: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { variables: { tags?: unknown } };
        sent.push(request.variables.tags);
        return new Response(
          JSON.stringify({
            data: { transactions: { pageInfo: { hasNextPage: false }, edges: [] } },
          }),
        );
      }),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_history",
        arguments: { address, chain: "arweave", tags },
      }),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
      provider: "turbo",
      data: [],
      pageFull: false,
    });
    expect(sent).toEqual([tags, tags]);
  });

  it.each([
    [{ chain: "bitcoin" }, /not supported by \w+; no provider serves this read on bitcoin$/],
    [
      { chain: "arweave", provider: "mempool" },
      /not supported by mempool; try turbo, ario, arweave$/,
    ],
  ])("refuses tag filters where the provider cannot apply them", async (route, message) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_history",
        arguments: {
          address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
          tags: [{ name: "Content-Type", values: ["text/plain"] }],
          ...route,
        },
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: textContaining('Operation "txHistoryTags"') },
    ]);
    expect(result.content[0]?.text).toMatch(message);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("treats an empty tag list as no filter on any chain", async () => {
    const hash = "4b064b5a6255ed94bb9c4347e370c5ad034db4d0550e5bd6775cbed65015ebe3";
    const tx = { txid: hash, blockheight: 1000, confirmations: 1, vin: [], vout: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ totalItems: 1, from: 0, to: 1, items: [tx] })),
      ),
    );
    const client = await connectTestClient();
    const result = parseToolResult(
      await client.callTool({
        name: "explorers_tx_history",
        arguments: { address: "Dcur2mcGjmENx4DhNqDctW5wJCVyT3Qeqkx", chain: "dcr", tags: [] },
      }),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toMatchObject({ provider: "dcrdata" });
  });

  it.each(["", "   "])(
    "rejects an empty-like provider instead of selecting a default",
    async (provider) => {
      const client = await connectTestClient();

      const response = parseToolResult(
        await client.callTool({
          name: "explorers_block",
          arguments: { blockNumber: 1, chain: "bitcoin", provider },
        }),
      );
      expect(response.isError).toBe(true);
      expect(response.content).toEqual([
        {
          type: "text",
          text: notTextContaining("blockscout"),
        },
      ]);
    },
  );

  it("includes the selected provider and balance snapshot context", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-28T12:34:56.789Z");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ coin_balance: "1" }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: {
          address: "0x0000000000000000000000000000000000000001",
          provider: "blockscout",
        },
      }),
    );
    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textMatching(
          /"provider":"blockscout"[\s\S]*"balance":"1"[\s\S]*"fetchedAt":"2026-08-28T12:34:56.789Z"[\s\S]*"blockNumber":null[\s\S]*"blockHash":null/,
        ),
      },
    ]);
  });

  it("falls past an automatically selected provider's rate limit", async () => {
    vi.stubEnv("ETHERSCAN_API_KEY", "configured");
    vi.stubEnv("BLOCKCHAIR_API_KEY", "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const payload = url.includes("etherscan.io")
          ? { status: "0", message: "NOTOK", result: "Max rate limit reached" }
          : { coin_balance: "1" };
        return new Response(JSON.stringify(payload), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: {
          address: "0x0000000000000000000000000000000000000001",
          chain: "ethereum",
        },
      }),
    );

    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textMatching(/"provider":"blockscout"[\s\S]*"balance":"1"/),
      },
    ]);
  }, 10_000);

  it("aborts the explorer request when the client cancels the call", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (init?.signal) signals.push(init.signal);
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const client = await connectTestClient();
    const controller = new AbortController();

    const call = client
      .callTool(
        {
          name: "explorers_balance",
          arguments: { address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", chain: "bitcoin" },
        },
        { signal: controller.signal },
      )
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    controller.abort();

    await call;
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
  });

  it("aborts ENS resolution when the client cancels the call", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (init?.signal) signals.push(init.signal);
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const client = await connectTestClient();
    const controller = new AbortController();

    const call = client
      .callTool(
        {
          name: "explorers_tx_history",
          arguments: { address: "vitalik.eth", provider: "blockscout" },
        },
        { signal: controller.signal },
      )
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    controller.abort();

    await call;
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
    expect(signals).toHaveLength(1);
  });

  it("returns one balance per address for a batch request", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ coin_balance: "1" }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: {
          address: [
            "0x0000000000000000000000000000000000000001",
            "0x0000000000000000000000000000000000000002",
          ],
          provider: "blockscout",
        },
      }),
    );
    expect(response.isError).not.toBe(true);
    const [content] = response.content as Array<{ type: string; text: string }>;
    const payload = JSON.parse(content!.text) as {
      provider: string;
      data: Array<{ address: string }>;
    };
    expect(payload.provider).toBe("blockscout");
    expect(payload.data.map((balance) => balance.address)).toEqual([
      "0x0000000000000000000000000000000000000001",
      "0x0000000000000000000000000000000000000002",
    ]);
  });

  it("answers one balance per address for a list a host sent as a JSON string", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          chain_stats: { funded_txo_sum: 1000, spent_txo_sum: 0 },
          mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 },
        }),
      ),
    );
    const client = await connectTestClient();
    const address = JSON.stringify([
      "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
      "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    ]);

    const result = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: { address, chain: "bitcoin" },
      }),
    );

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toMatchObject({
      provider: "mempool",
      data: [{ balance: "1000" }, { balance: "1000" }],
    });
  });

  it("rejects a whitespace-only address before any provider call", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("network must not be reached");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const client = await connectTestClient();

    for (const address of ["   ", ["   "]]) {
      const response = parseToolResult(
        await client.callTool({
          name: "explorers_balance",
          arguments: { address, provider: "blockscout" },
        }),
      );
      expect(response.isError).toBe(true);
      expect(response.content).toEqual([
        { type: "text", text: textContaining("Invalid arguments") },
      ]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reads a Bitcoin address on Bitcoin when no chain is given", async () => {
    const fetchSpy = vi.fn(async (_input: string | URL | Request) =>
      Response.json({
        chain_stats: { funded_txo_sum: 5000, spent_txo_sum: 0 },
        mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const client = await connectTestClient();

    const result = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: { address: "1AndrewYangForPresident2o2ozm6Pzd" },
      }),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "")).toMatchObject({
      provider: "mempool",
      data: { chain: "bitcoin", balance: "5000" },
    });
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("mempool.space");
  });

  it("rejects an address from another chain family before any provider call", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("network must not be reached");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: { address: "1AndrewYangForPresident2o2ozm6Pzd", chain: "ethereum" },
      }),
    );
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textContaining(
          "Address 1AndrewYangForPresident2o2ozm6Pzd is not valid on ethereum; its format matches bitcoin",
        ),
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an empty address list", async () => {
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_balance",
        arguments: { address: [], provider: "blockscout" },
      }),
    );
    expect(response.isError).toBe(true);
  });

  it.each([
    {
      tool: "explorers_balance",
      operation: "getBalance",
      arguments: {
        address: "0x0000000000000000000000000000000000000001",
        provider: DisabledProvider.key,
      },
    },
    {
      tool: "explorers_tx_history",
      operation: "getTxHistory",
      arguments: {
        address: "0x0000000000000000000000000000000000000001",
        provider: DisabledProvider.key,
      },
    },
    {
      tool: "explorers_utxos",
      operation: "getUtxos",
      arguments: {
        address: "0x0000000000000000000000000000000000000001",
        provider: DisabledProvider.key,
      },
    },
    {
      tool: "explorers_pubkey",
      operation: "getPubkey",
      arguments: {
        address: "0x0000000000000000000000000000000000000001",
        provider: DisabledProvider.key,
      },
    },
  ])("honors the disabled capability for $tool", async ({ tool, operation, arguments: args }) => {
    register(DisabledProvider, { chains: ["ethereum"] });
    const client = await connectTestClient();

    const response = parseToolResult(await client.callTool({ name: tool, arguments: args }));
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textContaining(`Operation "${operation}" not supported by blockscout`),
      },
    ]);
  });

  it("honors a disabled optional capability despite a method being present", async () => {
    register(DisabledProvider, { chains: ["ethereum"] });
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_block",
        arguments: { blockNumber: 1, provider: DisabledProvider.key },
      }),
    );
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textContaining('Operation "getBlockInfo" not supported by blockscout'),
      },
    ]);
  });

  it("routes Arweave balance and block reads through gateway REST", async () => {
    const address = "FPjbN_btYKzcf8QASjs30v5C0FPv7XpwKXENBW8dqVw";
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/balance")) return new Response("9007199254740993");
      return Response.json({
        height: 42,
        indep_hash: "block-hash",
        previous_block: "parent-hash",
        timestamp: 1528491598,
        reward_addr: "miner",
        txs: ["a", "b"],
      });
    });
    vi.stubGlobal("fetch", fetch);
    const client = await connectTestClient();
    const read = async (name: string, args: Readonly<Record<string, unknown>>) =>
      JSON.parse(
        parseToolResult(await client.callTool({ name, arguments: args })).content[0]?.text ?? "",
      ) as unknown;

    expect(await read("explorers_balance", { address, chain: "arweave" })).toMatchObject({
      provider: "turbo",
      data: {
        balance: "9007199254740993",
        balanceFormatted: "9007.199254740993",
        blockNumber: null,
      },
    });
    expect(await read("explorers_block", { blockNumber: 42, chain: "arweave" })).toMatchObject({
      provider: "turbo",
      data: { number: 42, hash: "block-hash", txCount: 2 },
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `https://turbo-gateway.com/wallet/${address}/balance`,
      "https://turbo-gateway.com/block/height/42",
    ]);
  });

  it("resolves ENS for history, contract, token and transfer reads", async () => {
    const resolved = `0x${"a".repeat(40)}`;
    const explorerUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("ensideas")) return Response.json({ address: resolved });
        explorerUrls.push(url);
        if (url.endsWith("token-balances")) return Response.json([]);
        return Response.json(
          url.includes("/smart-contracts/") ? { is_verified: false } : { items: [] },
        );
      }),
    );
    const client = await connectTestClient();

    for (const name of [
      "explorers_tx_history",
      "explorers_contract",
      "explorers_tokens",
      "explorers_token_transfers",
    ]) {
      const result = parseToolResult(
        await client.callTool({
          name,
          arguments: { address: "vitalik.eth", chain: "ethereum", provider: "blockscout" },
        }),
      );
      expect(result.isError).toBe(false);
    }

    expect(explorerUrls).toHaveLength(4);
    for (const url of explorerUrls) expect(url).toContain(resolved);
  });

  it("escapes C1, bidi and line separator characters in the JSON the model reads", async () => {
    const symbol = `T${String.fromCodePoint(0x9b)}2J${String.fromCodePoint(0x202e)}${String.fromCodePoint(0x2028)}x`;
    register(TokenProvider, { chains: ["ethereum"] });
    const holding = { ...LIVE_HOLDING, symbol };
    vi.spyOn(TokenProvider.prototype, "getTokenBalances").mockResolvedValue([holding]);
    const client = await connectTestClient();

    const text =
      parseToolResult(
        await client.callTool({
          name: "explorers_tokens",
          arguments: {
            address: "0x0000000000000000000000000000000000000001",
            provider: "blockscout",
          },
        }),
      ).content[0]?.text ?? "";

    expect(text).toContain("\\u009b2J\\u202e\\u2028x");
    for (const code of [0x9b, 0x202e, 0x2028])
      expect(text).not.toContain(String.fromCodePoint(code));
    expect(JSON.parse(text)).toMatchObject({ data: [{ symbol }] });
  });

  it("lists every tool with its title in the annotations Claude Code reads", async () => {
    const client = await connectTestClient();
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(12);
    for (const tool of tools) {
      expect(tool.annotations?.title).toBe(tool.title);
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("resolves ENS names before contract lookup", async () => {
    const resolvedAddress = "0x0000000000000000000000000000000000000001";
    register(ContractProvider, { chains: ["ethereum"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ address: resolvedAddress }), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = await connectTestClient();

    const response = parseToolResult(
      await client.callTool({
        name: "explorers_contract",
        arguments: { address: "vitalik.eth", chain: "ethereum", provider: ContractProvider.key },
      }),
    );
    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: textContaining(`"address":"${resolvedAddress}"`),
      },
    ]);
  });
});
