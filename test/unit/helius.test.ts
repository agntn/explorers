import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  AuthError,
  ExplorerError,
  NotFoundError,
  UnsupportedOperationError,
} from "../../src/core/errors.ts";
import { create } from "../../src/core/registry.ts";

const ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SIGNATURE =
  "5h6xBEauJ3PK6SWCZ1PGjBvj8vDdWG3KpwATGy1ARAXFSDwt8GFXM7W5Ncn16wmqokgpiKRLuS83KUxyZyv2sUYv";

const USDC_ASSET = {
  interface: "FungibleToken",
  id: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  content: { metadata: { name: "USD Coin", symbol: "USDC" } },
  token_info: {
    balance: 12_500_000,
    decimals: 6,
    price_info: { price_per_token: 0.999_85, total_price: 12.498 },
  },
};

const SYSTEM_TRANSFER = {
  signature: SIGNATURE,
  slot: 148_277_128,
  timestamp: 1_656_442_333,
  fee: 5000,
  feePayer: ADDRESS,
  transactionError: null,
  instructions: [{ programId: "11111111111111111111111111111111" }],
};

/* A string body is served verbatim, which is the only way to test integers JSON.stringify rounds. */
function stubJSON(body: unknown) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(text, { headers: { "Content-Type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/* Answer each call with the next body, repeating the last one once the list runs out. */
function stubJSONPages(bodies: readonly unknown[]) {
  let call = 0;
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const body = bodies[Math.min(call++, bodies.length - 1)];
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/* A page of interchangeable spam mints. */
function spamPage(count: number) {
  const items = Array.from({ length: count }, (_, index) => ({
    interface: "FungibleToken",
    id: `spam${index}`,
    content: { metadata: { symbol: "SPAM" } },
    token_info: { balance: 1, decimals: 0 },
  }));
  return { jsonrpc: "2.0", id: "explorers", result: { items } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("helius provider", () => {
  let provider: Awaited<ReturnType<typeof create>>;

  beforeEach(async () => {
    provider = await create("helius", { apiKey: "secret", baseUrl: "https://example.test/" });
  });

  it("pages wallet legs, not signatures or other owners in the same swap", async () => {
    const incoming = {
      fromUserAccount: "sender",
      toUserAccount: ADDRESS,
      mint: USDC_ASSET.id,
      tokenAmount: 2,
      tokenStandard: "Fungible",
    };
    const tx = {
      ...SYSTEM_TRANSFER,
      accountData: [
        {
          tokenBalanceChanges: [
            { mint: "other", rawTokenAmount: { decimals: 8 } },
            { mint: incoming.mint, rawTokenAmount: { decimals: 6, tokenAmount: "999" } },
          ],
        },
      ],
      tokenTransfers: [
        { ...incoming, toUserAccount: "pool" },
        { ...incoming, mint: "other" },
        { ...incoming, tokenStandard: "NonFungible" },
        incoming,
        {
          ...incoming,
          fromUserAccount: ADDRESS,
          toUserAccount: "seller",
          tokenAmount: 3992.432883,
        },
      ],
    };
    const fetch = stubJSONPages([
      Array.from({ length: 100 }, (_, index) => ({ ...SYSTEM_TRANSFER, signature: `sig${index}` })),
      [{ ...tx, transactionError: { error: "failed" } }, tx],
    ]);
    const result = await provider.getTokenTransfers!(ADDRESS, "solana", {
      token: incoming.mint,
      startBlock: 10,
      endBlock: tx.slot,
      sort: "asc",
      page: 2,
      limit: 1,
    });
    expect(result).toEqual([
      {
        contract: incoming.mint,
        symbol: incoming.mint,
        decimals: 6,
        value: "3992432883",
        valueFormatted: "3992.432883",
        from: ADDRESS,
        to: "seller",
        txHash: SIGNATURE,
        blockNumber: tx.slot,
        timestamp: new Date(tx.timestamp * 1000).toISOString(),
      },
    ]);
    const query = new URL(String(fetch.mock.calls[1]?.[0])).searchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      "token-accounts": "balanceChanged",
      "gte-slot": "10",
      "lte-slot": String(tx.slot),
      "sort-order": "asc",
      "after-signature": "sig99",
    });
  });

  it("keeps the last mint unit even when JSON numbers round to the same float", async () => {
    stubJSON(`[{"signature":"sig","slot":1,"timestamp":1700000000,
      "accountData":[{"tokenBalanceChanges":[{"mint":"mint","rawTokenAmount":{"decimals":9}}]}],
      "tokenTransfers":[
        {"mint":"mint","fromUserAccount":"sender","toUserAccount":"${ADDRESS}","tokenAmount":9007199.254740991},
        {"mint":"mint","fromUserAccount":"sender","toUserAccount":"${ADDRESS}","tokenAmount":9007199.2547409900}
      ]}]`);
    await expect(provider.getTokenTransfers!(ADDRESS)).resolves.toMatchObject([
      { value: "9007199254740991", valueFormatted: "9007199.254740991" },
      { value: "9007199254740990", valueFormatted: "9007199.25474099" },
    ]);
  });

  it("keeps a single base unit and rejects missing decimals or fractional base units", async () => {
    const movement = {
      fromUserAccount: "sender",
      toUserAccount: ADDRESS,
      mint: "mint",
      tokenAmount: 1e-9,
    };
    const tx = { ...SYSTEM_TRANSFER, tokenTransfers: [movement] };
    const accountData = [
      { tokenBalanceChanges: [{ mint: "mint", rawTokenAmount: { decimals: 9 } }] },
    ];
    stubJSONPages([
      [{ ...tx, accountData }],
      [tx],
      [{ ...tx, accountData, tokenTransfers: [{ ...movement, tokenAmount: 1e-10 }] }],
    ]);
    await expect(provider.getTokenTransfers!(ADDRESS)).resolves.toMatchObject([
      { value: "1", valueFormatted: "0.000000001" },
    ]);
    await expect(provider.getTokenTransfers!(ADDRESS)).rejects.toThrow(/decimals/);
    await expect(provider.getTokenTransfers!(ADDRESS)).rejects.toThrow(/exact mint units/);
  });

  it("requires a Helius API key", async () => {
    vi.stubEnv("HELIUS_API_KEY", "");
    await expect(create("helius")).rejects.toThrow(AuthError);
  });

  it("reports only explorer-backed capabilities", () => {
    expect(provider.capabilities).toEqual({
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
    });
    expect(provider.getGasData).toBeUndefined();
  });

  it("has no balance endpoint and says so", async () => {
    await expect(provider.getBalance(ADDRESS, "solana")).rejects.toThrow(UnsupportedOperationError);
  });

  it("maps enhanced transaction history with the api-key query param", async () => {
    const fetch = stubJSON([SYSTEM_TRANSFER]);

    await expect(provider.getTxHistory(ADDRESS, "solana", { limit: 3 })).resolves.toEqual([
      expect.objectContaining({
        hash: SIGNATURE,
        blockNumber: 148_277_128,
        from: ADDRESS,
        to: null,
        value: "0",
        fee: "5000",
        status: "success",
        isContractInteraction: false,
      }),
    ]);

    const [url] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(
      `https://example.test/v0/addresses/${ADDRESS}/transactions?api-key=secret&limit=3`,
    );
  });

  it("walks before-signature past the rows ahead of the requested page", async () => {
    const page = (start: number, length: number) =>
      Array.from({ length }, (_, index) => ({
        ...SYSTEM_TRANSFER,
        signature: `signature-${start + index}`,
        slot: 1000 - start - index,
      }));
    const fetch = stubJSONPages([page(0, 100), page(100, 20)]);

    const transactions = await provider.getTxHistory(ADDRESS, "solana", { limit: 60, page: 2 });

    expect(transactions.map(({ hash }) => hash)).toEqual(
      Array.from({ length: 60 }, (_, index) => `signature-${index + 60}`),
    );
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      `https://example.test/v0/addresses/${ADDRESS}/transactions?api-key=secret&limit=100`,
      `https://example.test/v0/addresses/${ADDRESS}/transactions?api-key=secret&limit=20&before-signature=signature-99`,
    ]);
    await expect(
      provider.getTxHistory(ADDRESS, "solana", { limit: 100, page: 11 }),
    ).rejects.toThrow("helius history requires a whole page from 1 and page * limit <= 1000");
  });

  it("stops at a short page instead of asking past the end", async () => {
    const fetch = stubJSON([SYSTEM_TRANSFER]);

    await expect(provider.getTxHistory(ADDRESS, "solana", { limit: 10, page: 3 })).resolves.toEqual(
      [],
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("walks oldest first through after-signature on request", async () => {
    const page = (start: number, length: number) =>
      Array.from({ length }, (_, index) => ({
        ...SYSTEM_TRANSFER,
        signature: `signature-${start + index}`,
        slot: 1000 + start + index,
      }));
    const fetch = stubJSONPages([page(0, 100), page(100, 20)]);

    const transactions = await provider.getTxHistory(ADDRESS, "solana", {
      sort: "asc",
      limit: 60,
      page: 2,
    });

    expect(transactions.map(({ blockNumber }) => blockNumber)).toEqual(
      Array.from({ length: 60 }, (_, index) => 1060 + index),
    );
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).search)).toEqual([
      "?api-key=secret&limit=100&sort-order=asc",
      "?api-key=secret&limit=20&sort-order=asc&after-signature=signature-99",
    ]);
  });

  it("sends block bounds as inclusive slot filters on every page", async () => {
    const page = (start: number, length: number) =>
      Array.from({ length }, (_, index) => ({
        ...SYSTEM_TRANSFER,
        signature: `signature-${start + index}`,
      }));
    const fetch = stubJSONPages([page(0, 100), page(100, 50)]);

    await provider.getTxHistory(ADDRESS, "solana", {
      startBlock: 250_000_000,
      endBlock: 250_100_000,
      limit: 100,
      page: 2,
    });

    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).search)).toEqual([
      "?api-key=secret&limit=100&gte-slot=250000000&lte-slot=250100000",
      "?api-key=secret&limit=100&gte-slot=250000000&lte-slot=250100000&before-signature=signature-99",
    ]);
  });

  it("refuses block bounds Helius cannot read before any request", async () => {
    const fetch = stubJSON([SYSTEM_TRANSFER]);

    for (const bounds of [
      { startBlock: -1 },
      { endBlock: 1.5 },
      { startBlock: 20, endBlock: 10 },
    ]) {
      await expect(provider.getTxHistory(ADDRESS, "solana", bounds)).rejects.toMatchObject({
        message: "Helius block bounds must be whole slots from 0 with startBlock <= endBlock",
        provider: "helius",
      });
    }
    expect(fetch).not.toHaveBeenCalled();

    await provider.getTxHistory(ADDRESS, "solana", { sort: "desc", limit: 5 });
    expect(new URL(String(fetch.mock.calls[0]?.[0])).search).toBe("?api-key=secret&limit=5");
  });

  it("marks non-system programs as contract interactions and errors as failed", async () => {
    stubJSON([
      {
        ...SYSTEM_TRANSFER,
        transactionError: { error: "custom" },
        instructions: [{ programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" }],
      },
    ]);

    await expect(provider.getTxHistory(ADDRESS, "solana")).resolves.toEqual([
      expect.objectContaining({ status: "failed", isContractInteraction: true }),
    ]);
  });

  it("fetches one transaction through the parse endpoint", async () => {
    const fetch = stubJSON([SYSTEM_TRANSFER]);

    await expect(provider.getTxDetail!(SIGNATURE, "solana")).resolves.toMatchObject({
      hash: SIGNATURE,
      blockNumber: 148_277_128,
      status: "success",
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://example.test/v0/transactions?api-key=secret");
    expect(JSON.parse(String(init?.body))).toEqual({ transactions: [SIGNATURE] });
  });

  it("throws NotFoundError when the parse endpoint returns no transaction", async () => {
    stubJSON([]);
    await expect(provider.getTxDetail!(SIGNATURE, "solana")).rejects.toThrow(NotFoundError);
  });

  it("maps fungible DAS assets to token balances", async () => {
    const fetch = stubJSON({ jsonrpc: "2.0", id: "explorers", result: { items: [USDC_ASSET] } });

    await expect(provider.getTokenBalances!(ADDRESS, "solana")).resolves.toEqual([
      {
        contract: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        symbol: "USDC",
        name: "USD Coin",
        decimals: 6,
        balance: "12500000",
        balanceFormatted: "12.5",
        priceUsd: 0.999_85,
        valueUsd: 12.498,
      },
    ]);

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://example.test/?api-key=secret");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      method: "searchAssets",
      params: { ownerAddress: ADDRESS, tokenType: "fungible", limit: 1000, page: 1 },
    });
  });

  it("keeps a balance past the safe integer range down to its last digit", async () => {
    stubJSON(
      '{"jsonrpc":"2.0","id":"explorers","result":{"items":[{"id":"mint","token_info":{"balance":5534023222112865480,"decimals":6}}]}}',
    );

    await expect(provider.getTokenBalances!(ADDRESS, "solana")).resolves.toMatchObject([
      { balance: "5534023222112865480", balanceFormatted: "5534023222112.86548" },
    ]);
  });

  it("falls back to the token program symbol and drops empty holdings on request", async () => {
    stubJSON({
      jsonrpc: "2.0",
      id: "explorers",
      result: {
        items: [
          USDC_ASSET,
          {
            interface: "FungibleAsset",
            id: "So11111111111111111111111111111111111111112",
            content: { metadata: { name: "Wrapped SOL" } },
            token_info: { balance: 0, decimals: 9, symbol: "wSOL" },
          },
        ],
      },
    });

    await expect(
      provider.getTokenBalances!(ADDRESS, "solana", { nonZeroOnly: false }),
    ).resolves.toMatchObject([{ symbol: "USDC" }, { symbol: "wSOL", balance: "0" }]);

    await expect(
      provider.getTokenBalances!(ADDRESS, "solana", { nonZeroOnly: true }),
    ).resolves.toHaveLength(1);
  });

  it("walks past the 1000-item page a spammed wallet fills", async () => {
    const fetch = stubJSONPages([spamPage(1000), spamPage(3)]);

    await expect(provider.getTokenBalances!(ADDRESS, "solana")).resolves.toHaveLength(1003);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toMatchObject({
      params: { page: 2 },
    });
  });

  it("stops walking rather than following full pages without end", async () => {
    const fetch = stubJSONPages([spamPage(1000)]);

    await expect(provider.getTokenBalances!(ADDRESS, "solana")).resolves.toHaveLength(20_000);
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  it("surfaces a JSON-RPC error instead of an empty holdings list", async () => {
    stubJSON({
      jsonrpc: "2.0",
      id: "explorers",
      error: { code: -32_602, message: "Validation Error: Invalid pubkey nope" },
    });

    await expect(provider.getTokenBalances!(ADDRESS, "solana")).rejects.toThrow(ExplorerError);

    stubJSON({ jsonrpc: "2.0", id: "explorers", result: null });
    await expect(provider.getTokenBalances!(ADDRESS, "solana")).rejects.toThrow(ExplorerError);
  });

  it("rejects non-Solana chains", async () => {
    await expect(provider.getTxHistory(ADDRESS, "ethereum")).rejects.toThrow();
    await expect(provider.getTokenBalances!(ADDRESS, "ethereum")).rejects.toThrow();
  });
});
