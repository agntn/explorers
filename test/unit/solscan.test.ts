import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AuthError } from "../../src/core/errors.ts";
import { create } from "../../src/core/registry.ts";

const ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

function accountTransaction(index: number) {
  return {
    slot: 100 - index,
    fee: "5000",
    status: "Success",
    signer: ADDRESS,
    block_time: 1_700_000_000 - index,
    tx_hash: `signature-${index}`,
  };
}

function stubJSON(body: unknown) {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("solscan provider", () => {
  let provider: Awaited<ReturnType<typeof create>>;

  beforeEach(async () => {
    provider = await create("solscan", { apiKey: "secret", baseUrl: "https://example.test/" });
  });

  it("counts wrapped SOL, not native SOL or account changes, before paging", async () => {
    const row = {
      block_id: 275_794_898,
      trans_id: "signature",
      block_time: 1_720_171_655,
      activity_type: "ACTIVITY_SPL_TRANSFER",
      from_address: "sender",
      to_address: ADDRESS,
      from_token_account: "source",
      to_token_account: "destination",
      token_address: "So11111111111111111111111111111111111111112",
      token_decimals: 9,
      amount: 1_587_870_559,
    };
    const native = { ...row, token_address: "So11111111111111111111111111111111111111111" };
    const fetch = stubJSON({
      success: true,
      data: [
        native,
        { ...row, activity_type: "ACTIVITY_SPL_MINT" },
        row,
        { ...row, from_address: ADDRESS, to_address: "recipient", amount: "9007199254740993" },
      ],
    });
    await expect(
      provider.getTokenTransfers!(ADDRESS, "solana", { limit: 1, page: 2 }),
    ).resolves.toEqual([
      {
        from: ADDRESS,
        to: "recipient",
        contract: row.token_address,
        symbol: row.token_address,
        txHash: "signature",
        blockNumber: row.block_id,
        timestamp: "2024-07-05T09:27:35.000Z",
        value: "9007199254740993",
        decimals: 9,
        valueFormatted: "9007199.254740993",
      },
    ]);
    await expect(
      provider.getTokenTransfers!(ADDRESS, "solana", {
        token: row.token_address,
        sort: "asc",
        limit: 1,
      }),
    ).resolves.toMatchObject([{ valueFormatted: "1.587870559" }]);
    const url = new URL(String(fetch.mock.calls[1]?.[0]));
    expect(url.pathname).toBe("/account/transfer");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      address: ADDRESS,
      token: row.token_address,
      sort_order: "asc",
      "activity_type[]": "ACTIVITY_SPL_TRANSFER",
    });
  });

  it("rejects slot bounds instead of returning transfers outside the range", async () => {
    const fetch = stubJSON([]);
    await expect(provider.getTokenTransfers!(ADDRESS, "solana", { startBlock: 0 })).rejects.toThrow(
      /slot bounds/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires a Solscan API key", async () => {
    vi.stubEnv("SOLSCAN_API_KEY", "");
    await expect(create("solscan")).rejects.toThrow(AuthError);
  });

  it("reports only explorer-backed capabilities", () => {
    expect(provider.capabilities).toEqual({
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
    });
    expect(provider.getGasData).toBeUndefined();
  });

  it("gets lamport balance through account/detail with token auth", async () => {
    const fetch = stubJSON({
      success: true,
      data: { account: ADDRESS, lamports: "1500000000" },
    });

    await expect(provider.getBalance(ADDRESS, "solana")).resolves.toMatchObject({
      address: ADDRESS,
      chain: "solana",
      balance: "1500000000",
      balanceFormatted: "1.5",
      symbol: "SOL",
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`https://example.test/account/detail?address=${ADDRESS}`);
    expect(new Headers(init?.headers).get("token")).toBe("secret");
  });

  it("maps indexed account transactions", async () => {
    stubJSON({
      success: true,
      data: [
        {
          slot: 42,
          fee: "5000",
          status: "Success",
          signer: ADDRESS,
          block_time: 1_700_000_000,
          tx_hash: "signature",
          program_ids: ["program"],
        },
      ],
    });

    await expect(provider.getTxHistory(ADDRESS, "solana", { limit: 3 })).resolves.toEqual([
      expect.objectContaining({
        hash: "signature",
        blockNumber: 42,
        from: ADDRESS,
        fee: "5000",
        status: "success",
        isContractInteraction: true,
      }),
    ]);
  });

  it("uses the first signer as the sender and keeps the full list in raw history", async () => {
    const signers = ["fee-payer", ADDRESS];
    stubJSON({
      success: true,
      data: [
        { ...accountTransaction(0), signer: signers },
        { ...accountTransaction(1), signer: [] },
        { ...accountTransaction(2), signer: [ADDRESS] },
      ],
    });

    await expect(provider.getTxHistory(ADDRESS, "solana", { limit: 3 })).resolves.toMatchObject([
      { from: "fee-payer", raw: { signer: signers } },
      { from: "", raw: { signer: [] } },
      { from: ADDRESS },
    ]);
  });

  it("continues account history until the requested limit", async () => {
    const firstPage = Array.from({ length: 40 }, (_, index) => accountTransaction(index));
    const secondPage = Array.from({ length: 40 }, (_, index) => accountTransaction(index + 40));
    const thirdPage = Array.from({ length: 20 }, (_, index) => accountTransaction(index + 80));
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: firstPage }), {
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: secondPage }), {
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: thirdPage }), {
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetch);

    const transactions = await provider.getTxHistory(ADDRESS, "solana", { limit: 100 });

    expect(transactions.map(({ hash }) => hash)).toEqual(
      Array.from({ length: 100 }, (_, index) => `signature-${index}`),
    );
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      `https://example.test/account/transactions?address=${ADDRESS}&limit=40`,
      `https://example.test/account/transactions?address=${ADDRESS}&before=signature-39&limit=40`,
      `https://example.test/account/transactions?address=${ADDRESS}&before=signature-79&limit=40`,
    ]);
  });

  it("walks the before cursor past the rows ahead of the requested page", async () => {
    const page = (start: number) =>
      new Response(
        JSON.stringify({
          success: true,
          data: Array.from({ length: 40 }, (_, index) => accountTransaction(start + index)),
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    const fetch = vi.fn().mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(40));
    vi.stubGlobal("fetch", fetch);

    const transactions = await provider.getTxHistory(ADDRESS, "solana", { limit: 30, page: 2 });

    expect(transactions.map(({ hash }) => hash)).toEqual(
      Array.from({ length: 30 }, (_, index) => `signature-${index + 30}`),
    );
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      `https://example.test/account/transactions?address=${ADDRESS}&limit=40`,
      `https://example.test/account/transactions?address=${ADDRESS}&before=signature-39&limit=40`,
    ]);
    await expect(
      provider.getTxHistory(ADDRESS, "solana", { limit: 100, page: 11 }),
    ).rejects.toThrow("solscan history requires a whole page from 1 and page * limit <= 1000");
  });

  it("refuses ascending history and block bounds before any request", async () => {
    const fetch = stubJSON({ success: true, data: [accountTransaction(0)] });

    await expect(provider.getTxHistory(ADDRESS, "solana", { sort: "asc" })).rejects.toMatchObject({
      message: "Solscan lists account history newest first only",
      provider: "solscan",
    });
    for (const bounds of [{ startBlock: 1 }, { endBlock: 2 }, { startBlock: 1, endBlock: 2 }]) {
      await expect(provider.getTxHistory(ADDRESS, "solana", bounds)).rejects.toMatchObject({
        message: "Solscan account history takes no block bounds",
        provider: "solscan",
      });
    }
    expect(fetch).not.toHaveBeenCalled();

    await provider.getTxHistory(ADDRESS, "solana", { sort: "desc", limit: 5 });
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      `https://example.test/account/transactions?address=${ADDRESS}&limit=40`,
    ]);
  });

  it("stops when Solscan repeats a transaction page", async () => {
    const page = Array.from({ length: 40 }, (_, index) => accountTransaction(index));
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ success: true, data: page }), {
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetch);

    const transactions = await provider.getTxHistory(ADDRESS, "solana", { limit: 80 });

    expect(transactions).toHaveLength(40);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("maps transaction and block details", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              tx_hash: "signature",
              block_id: 42,
              block_time: 1_700_000_000,
              fee: 5000,
              signer: ["fee-payer", ADDRESS],
              status: 1,
              compute_units_consumed: 25000,
              programs_involved: ["program"],
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              fee_rewards: 1000,
              transactions_count: 12,
              current_slot: 42,
              block_height: 40,
              block_time: 1_700_000_000,
              blockhash: "blockhash",
              parent_slot: 41,
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(provider.getTxDetail!("signature", "solana")).resolves.toMatchObject({
      hash: "signature",
      blockNumber: 42,
      from: "fee-payer",
      gasUsed: "25000",
      status: "success",
    });
    await expect(provider.getBlockInfo!(42, "solana")).resolves.toMatchObject({
      number: 42,
      hash: "blockhash",
      parentHash: "41",
      txCount: 12,
    });
  });

  it("rejects non-Solana chains", async () => {
    await expect(provider.getBalance(ADDRESS, "ethereum")).rejects.toThrow();
  });
});
