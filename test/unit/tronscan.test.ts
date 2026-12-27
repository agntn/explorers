import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AuthError, NotFoundError } from "../../src/core/errors.ts";
import { create } from "../../src/core/registry.ts";

const ADDRESS = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
}

function stubJSON(body: unknown) {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("tronscan provider", () => {
  let provider: Awaited<ReturnType<typeof create>>;

  beforeEach(async () => {
    provider = await create("tronscan", { apiKey: "secret", baseUrl: "https://example.test/" });
  });

  it("requires a TRONSCAN API key", async () => {
    vi.stubEnv("TRONSCAN_API_KEY", "");
    await expect(create("tronscan")).rejects.toThrow(AuthError);
  });

  it("reports explorer-backed capabilities", () => {
    expect(provider.capabilities).toEqual({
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
    });
    expect(provider.getGasData).toBeUndefined();
  });

  it("gets account balance with TRON-PRO-API-KEY", async () => {
    const fetch = stubJSON({ address: ADDRESS, balance: 1_250_000, balanceStr: "1250000" });

    await expect(provider.getBalance(ADDRESS, "tron")).resolves.toMatchObject({
      address: ADDRESS,
      chain: "tron",
      balance: "1250000",
      balanceFormatted: "1.25",
      symbol: "TRX",
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`https://example.test/api/accountv2?address=${ADDRESS}`);
    expect(new Headers(init?.headers).get("TRON-PRO-API-KEY")).toBe("secret");
  });

  it("maps account transaction history", async () => {
    const fetch = stubJSON({
      data: [
        {
          hash: "a".repeat(64),
          timestamp: 1_700_000_000_000,
          block: 42,
          ownerAddress: ADDRESS,
          toAddress: "TRecipient",
          contractType: 1,
          confirmed: true,
          revert: false,
          contractRet: "SUCCESS",
          amount: "1000000",
          cost: { fee: "10" },
        },
      ],
    });

    await expect(provider.getTxHistory(ADDRESS, "tron", { limit: 3 })).resolves.toEqual([
      expect.objectContaining({
        hash: "a".repeat(64),
        blockNumber: 42,
        from: ADDRESS,
        to: "TRecipient",
        value: "1000000",
        fee: "10",
        status: "success",
      }),
    ]);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("sort=-timestamp");
  });

  it("asks for the requested page through start", async () => {
    const fetch = stubJSON({ data: [] });

    await provider.getTxHistory(ADDRESS, "tron", { limit: 50, page: 3 });
    await provider.getTxHistory(ADDRESS, "tron", { limit: 80, page: 2 });

    const queries = fetch.mock.calls.map(([input]) =>
      Object.fromEntries(new URL(String(input)).searchParams),
    );
    expect(queries).toEqual([
      expect.objectContaining({ limit: "50", start: "100" }),
      expect.objectContaining({ limit: "50", start: "50" }),
    ]);
    await expect(provider.getTxHistory(ADDRESS, "tron", { limit: 50, page: 201 })).rejects.toThrow(
      "tronscan history requires a whole page from 1 and page * limit <= 10000",
    );
  });

  it("sends ascending order as timestamp", async () => {
    const fetch = stubJSON({ data: [] });

    await provider.getTxHistory(ADDRESS, "tron", { sort: "asc" });

    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("sort")).toBe("timestamp");
  });

  it("keeps both ends of a TRONSCAN address history window", async () => {
    const address = "TUKkqs5Q5pmquxxidttr4V5r5L81iShcEa";
    const first = { number: 89238498, timestamp: 1798390569000 };
    const last = { number: 89238630, timestamp: 1798390965000 };
    const fetch = stubJSON({
      data: [
        {
          block: last.number,
          timestamp: last.timestamp,
          ownerAddress: address,
          hash: "aaddfb9416d9376be2005b669d6ee84e3ef2f617983a73c19538b926e4a3a333",
        },
        {
          block: first.number,
          timestamp: first.timestamp,
          toAddress: address,
          hash: "4e8c89e1cf5ac526da9efd66fd0f272a1e945be6dc8c2e89ac2273f478a2fd2d",
        },
        {
          block: first.number,
          timestamp: first.timestamp,
          toAddress: address,
          hash: "17814fb58ca5b86fc22991c26472c2256dfd0dada07e1de84ece00d7f672a935",
        },
      ],
    });
    fetch
      .mockResolvedValueOnce(jsonResponse({ data: [first] }))
      .mockResolvedValueOnce(jsonResponse({ data: [last] }));

    const rows = await provider.getTxHistory(address, "tron", {
      startBlock: first.number,
      endBlock: last.number,
      limit: 5,
    });
    expect(rows.map((row) => row.blockNumber)).toEqual([last.number, first.number, first.number]);
    const urls = fetch.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map((url) => url.pathname)).toEqual([
      "/api/block",
      "/api/block",
      "/api/transaction",
    ]);
    expect(urls.slice(0, 2).map((url) => url.searchParams.get("number"))).toEqual([
      "89238498",
      "89238630",
    ]);
    expect(Object.fromEntries(urls[2]!.searchParams)).toEqual({
      address,
      start_timestamp: "1798390569000",
      end_timestamp: "1798390965000",
      limit: "5",
      start: "0",
      sort: "-timestamp",
    });
  });

  it.each([
    [{ startBlock: 0 }, { start_timestamp: "1529891460000" }],
    [{ endBlock: 0 }, { end_timestamp: "1529891460000" }],
    [
      { startBlock: 0, endBlock: 0 },
      { start_timestamp: "1529891460000", end_timestamp: "1529891460000" },
    ],
  ] as const)("reads genesis once for %o and pages inside the window", async (bounds, times) => {
    const fetch = stubJSON({ data: [] });
    fetch.mockResolvedValueOnce(jsonResponse({ data: [{ number: 0, timestamp: 1529891460000 }] }));
    await provider.getTxHistory(ADDRESS, "tron", { ...bounds, page: 2, limit: 3, sort: "asc" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(new URL(String(fetch.mock.calls[1]?.[0])).searchParams)).toEqual({
      address: ADDRESS,
      limit: "3",
      start: "3",
      sort: "timestamp",
      ...times,
    });
  });

  it.each([{ startBlock: -1 }, { endBlock: 1.5 }, { startBlock: 20, endBlock: 10 }])(
    "rejects invalid bounds %o before any request",
    async (bounds) => {
      const fetch = stubJSON({ data: [] });
      await expect(provider.getTxHistory(ADDRESS, "tron", bounds)).rejects.toThrow(
        "whole block heights",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("never drops a missing upper bound to read the whole history", async () => {
    const fetch = stubJSON({ total: 0, data: [], rangeTotal: 0 });
    await expect(
      provider.getTxHistory(ADDRESS, "tron", { endBlock: 999999999 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a page outside the requested heights rather than shortening it", async () => {
    const fetch = stubJSON({ data: [{ block: 41, timestamp: 1700000000000 }] });
    fetch.mockResolvedValueOnce(jsonResponse({ data: [{ number: 42, timestamp: 1700000003000 }] }));
    await expect(provider.getTxHistory(ADDRESS, "tron", { startBlock: 42 })).rejects.toThrow(
      "outside the requested block range",
    );
  });

  it("keeps unconfirmed transactions pending", async () => {
    stubJSON({
      data: [
        {
          hash: "a".repeat(64),
          timestamp: 1_700_000_000_000,
          block: 42,
          ownerAddress: ADDRESS,
          toAddress: "TRecipient",
          contractType: 1,
          confirmed: false,
          revert: false,
          contractRet: "SUCCESS",
          amount: "1000000",
          cost: { fee: "10" },
        },
      ],
    });

    await expect(provider.getTxHistory(ADDRESS, "tron", { limit: 1 })).resolves.toEqual([
      expect.objectContaining({ status: "pending" }),
    ]);
  });

  it("maps transaction and block details", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          hash: "a".repeat(64),
          timestamp: 1_700_000_000_000,
          block: 42,
          ownerAddress: ADDRESS,
          contractType: 31,
          revert: false,
          contractRet: "SUCCESS",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              number: 42,
              hash: "blockhash",
              timestamp: 1_700_000_000_000,
              nrOfTrx: 12,
              witnessAddress: "TWitness",
            },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(provider.getTxDetail!("a".repeat(64), "tron")).resolves.toMatchObject({
      hash: "a".repeat(64),
      blockNumber: 42,
      status: "success",
      isContractInteraction: true,
    });
    await expect(provider.getBlockInfo!(42, "tron")).resolves.toMatchObject({
      number: 42,
      hash: "blockhash",
      miner: "TWitness",
      txCount: 12,
    });
  });

  it("rejects non-TRON chains", async () => {
    await expect(provider.getBalance(ADDRESS, "ethereum")).rejects.toThrow();
  });
});
