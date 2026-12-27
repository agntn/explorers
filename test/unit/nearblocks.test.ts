import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  AuthError,
  ExplorerError,
  NotFoundError,
  UnsupportedChainError,
} from "../../src/core/errors.ts";
import { classify } from "../../docs/app/utils/entities.ts";
import { hasNextPage } from "../../docs/app/utils/providers.ts";
import { resolveInput } from "../../src/core/input.ts";
import { create } from "../../src/core/registry.ts";
import { normalizeChain } from "../../src/core/types.ts";

const BASE = "https://api.nearblocks.io/v3";
const HASH = "8jYJhEUSv2M7b5mFiM6e1RLjARRip5CK8LP5SFJrjcAe";
const BLOCK = {
  block_hash: "C76SZ4KbP8SFSvgiharubhriB8djkeakaw4U8vhLzPWd",
  block_height: "230970558",
  block_timestamp: "1798401106031238075",
};
const TX = {
  transaction_hash: HASH,
  block: BLOCK,
  block_timestamp: BLOCK.block_timestamp,
  signer_account_id: "sendler-alchemy.near",
  receiver_account_id: "near",
  actions: [{ action: "FUNCTION_CALL", method: "storage_deposit" }],
  actions_agg: { deposit: "1250000000000000000000" },
  outcomes: { status: false },
  outcomes_agg: { transaction_fee: "131876007321700000000" },
};
const WRAPPED = {
  contract: "wrap.near",
  decimals: 24,
  name: "Wrapped NEAR fungible token",
  symbol: "wNEAR",
};
const TRANSFER = {
  affected_account_id: "wrap.near",
  involved_account_id: "intents.near",
  contract_account_id: "wrap.near",
  cause: "TRANSFER",
  block: { block_height: "225088781", block_timestamp: "1794992323838459789" },
  block_timestamp: "1794992324359500905",
  transaction_hash: "JUsW1szkTVqDDWvcirA5z464sj41s5u5jfHq8XLwVQP",
  delta_amount: "300000000000000000000000",
  meta: WRAPPED,
};

function stubApi(...responses: readonly unknown[]) {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = responses[requests.length];
    requests.push(new Request(input, init));
    return response instanceof Response ? response : Response.json(response);
  });
  return requests;
}

beforeEach(() => {
  vi.stubEnv("NEARBLOCKS_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("NEAR explorer", () => {
  it("checks decoded hashes and keeps numeric accounts outside the block range", () => {
    expect(classify(HASH, "near")).toBe("tx");
    expect(classify("A".repeat(32), "near")).toBe("address");
    expect(classify("1".repeat(32), "near")).toBe("address");
    expect(classify("1234567890", "near")).toBe("block");
    expect(classify("2000000001", "near")).toBe("address");
    expect(classify("001", "near")).toBe("address");
  });

  it("stops a full page at the NearBlocks window, not at every provider's tenth page", () => {
    const list = { provider: "nearblocks", count: 25, limit: 25, page: 10 };
    expect(hasNextPage({ ...list, page: 9 })).toBe(true);
    expect(hasNextPage(list)).toBe(false);
    expect(hasNextPage({ ...list, provider: "etherscan" })).toBe(true);
    expect(hasNextPage({ ...list, page: 1, count: 24 })).toBe(false);
  });
});

describe("nearblocks provider", () => {
  it("keeps .eth accounts on an explicit NEAR chain without looking up ENS", async () => {
    const requests = stubApi();
    await expect(resolveInput("alice.eth", normalizeChain("near"))).resolves.toEqual({
      address: "alice.eth",
      type: "address",
    });
    expect(requests).toEqual([]);
  });

  it("reads liquid yoctoNEAR without adding stake or sending credentials", async () => {
    const requests = stubApi({
      data: { account_id: "near", amount: "69275457582523329944268221650", amount_staked: "1000" },
    });
    const provider = await create("nearblocks");
    await expect(provider.getBalance("near")).resolves.toMatchObject({
      address: "near",
      chain: "near",
      symbol: "NEAR",
      balance: "69275457582523329944268221650",
      balanceFormatted: "69275.45758252332994426822165",
      blockNumber: null,
    });
    expect(requests[0]!.url).toBe(`${BASE}/accounts/near/balance`);
    expect(requests[0]!.headers.has("authorization")).toBe(false);
  });

  it("uses the custom base and sends the explicit key only as a bearer token", async () => {
    vi.stubEnv("NEARBLOCKS_API_KEY", "environment-key");
    const requests = stubApi({ data: { account_id: "wrap.near", amount: "0" } });
    const provider = await create("nearblocks", {
      baseUrl: "https://example.test/api/",
      apiKey: "explicit-key",
    });
    await expect(provider.getBalance("wrap.near", "near")).resolves.toMatchObject({ balance: "0" });
    expect(requests[0]!.url).toBe("https://example.test/api/accounts/wrap.near/balance");
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer explicit-key");
  });

  it("reports a rejected environment key as an authentication failure", async () => {
    vi.stubEnv("NEARBLOCKS_API_KEY", "invalid-key");
    const requests = stubApi(Response.json({ message: "Unauthorized" }, { status: 401 }));
    const provider = await create("nearblocks");
    await expect(provider.getBalance("near")).rejects.toBeInstanceOf(AuthError);
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer invalid-key");
  });

  it("does not report missing records as empty accounts or transactions", async () => {
    stubApi({ data: null }, { data: null }, { data: null });
    const provider = await create("nearblocks");
    await expect(provider.getBalance("missing.near")).rejects.toBeInstanceOf(NotFoundError);
    await expect(provider.getTxDetail!(HASH)).rejects.toBeInstanceOf(NotFoundError);
    await expect(provider.getBlockInfo!(230_970_558)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rejects other chains and unsupported history windows before requesting data", async () => {
    const requests = stubApi();
    const provider = await create("nearblocks");
    await expect(provider.getBalance("near", "ethereum")).rejects.toBeInstanceOf(
      UnsupportedChainError,
    );
    for (const options of [
      { sort: "asc" as const },
      { startBlock: 0 },
      { endBlock: 1 },
      { page: 3, limit: 100 },
    ]) {
      await expect(provider.getTxHistory("near", "near", options)).rejects.toBeInstanceOf(
        ExplorerError,
      );
    }
    expect(requests).toEqual([]);
  });

  it("walks next_page to return only the requested history window", async () => {
    const older = {
      ...TX,
      transaction_hash: "GzZW1pNKirAQbzav5y4kgpG82M9bFVNTKkqW6UDj8sN",
      signer_account_id: "free-name.herewallet.near",
      block: { block_height: "230970398", block_timestamp: "1798401011315189212" },
      block_timestamp: "1798401011315189212",
      actions: [{ action: "FUNCTION_CALL", method: "create_account" }],
      actions_agg: { deposit: "1" },
      outcomes: { status: true },
      outcomes_agg: { transaction_fee: "7438449057306800000000" },
    };
    const requests = stubApi(
      { data: [TX], meta: { next_page: "next+/=" } },
      { data: [older], meta: { next_page: "unused" } },
    );
    const provider = await create("nearblocks");
    const rows = await provider.getTxHistory("near", "near", { page: 2, limit: 1 });
    expect(rows).toMatchObject([
      {
        hash: older.transaction_hash,
        from: "free-name.herewallet.near",
        to: "near",
        blockNumber: 230_970_398,
        timestamp: "2026-12-27T19:50:11.315Z",
        value: "1",
        valueFormatted: "0.000000000000000000000001",
        fee: "7438449057306800000000",
        status: "success",
        isContractInteraction: true,
      },
    ]);
    expect(requests.map(({ url }) => new URL(url).searchParams.get("next"))).toEqual([
      null,
      "next+/=",
    ]);
    expect(new URL(requests[0]!.url).pathname).toBe("/v3/accounts/near/txns");
    expect(new URL(requests[1]!.url).searchParams.get("limit")).toBe("1");
  });

  it("keeps the attached deposit and actual transaction fee on a failed function call", async () => {
    const requests = stubApi({ data: TX });
    const provider = await create("nearblocks");
    await expect(provider.getTxDetail!(HASH, "near")).resolves.toMatchObject({
      hash: HASH,
      from: "sendler-alchemy.near",
      to: "near",
      blockNumber: 230_970_558,
      timestamp: "2026-12-27T19:51:46.031Z",
      value: "1250000000000000000000",
      valueFormatted: "0.00125",
      fee: "131876007321700000000",
      status: "failed",
      isContractInteraction: true,
      raw: TX,
    });
    expect(requests[0]!.url).toBe(`${BASE}/txns/${HASH}`);
  });

  it("reads a block by height and counts transactions rather than receipts", async () => {
    const requests = stubApi({
      data: {
        ...BLOCK,
        author_account_id: "nearvana.poolv1.near",
        prev_block_hash: "3JTYd3nWqZ6ZCaY4LhrHHoXjehERQ5j5hRN8KKMLjRJ4",
        chunks_agg: { count: 10, gas_limit: "10000000000000000", gas_used: "39484110075531" },
        transactions_agg: { count: 4 },
        receipts_agg: { count: 19 },
      },
    });
    const provider = await create("nearblocks");
    await expect(provider.getBlockInfo!(230_970_558, "near")).resolves.toMatchObject({
      number: 230_970_558,
      hash: BLOCK.block_hash,
      parentHash: "3JTYd3nWqZ6ZCaY4LhrHHoXjehERQ5j5hRN8KKMLjRJ4",
      timestamp: "2026-12-27T19:51:46.031Z",
      miner: "nearvana.poolv1.near",
      gasUsed: "39484110075531",
      gasLimit: "10000000000000000",
      txCount: 4,
    });
    expect(requests[0]!.url).toBe(`${BASE}/blocks/230970558`);
  });

  it("follows the holdings cursor and formats each token using its own decimals", async () => {
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const requests = stubApi(
      {
        data: [
          {
            contract: usdc,
            amount: "1216197351",
            meta: { contract: usdc, decimals: 6, name: "USDC", symbol: "USDC" },
          },
        ],
        meta: { next_page: "more=" },
      },
      {
        data: [{ contract: "wrap.near", amount: "107850764923243453203839068", meta: WRAPPED }],
        meta: {},
      },
    );
    const provider = await create("nearblocks");
    await expect(provider.getTokenBalances!("wrap.near", "near")).resolves.toMatchObject([
      {
        contract: usdc,
        symbol: "USDC",
        decimals: 6,
        balance: "1216197351",
        balanceFormatted: "1216.197351",
      },
      {
        ...WRAPPED,
        balance: "107850764923243453203839068",
        balanceFormatted: "107.850764923243453203839068",
      },
    ]);
    expect(new URL(requests[0]!.url).pathname).toBe("/v3/accounts/wrap.near/assets/fts");
    expect(new URL(requests[1]!.url).searchParams.get("next")).toBe("more=");
  });

  it("maps signed token deltas to transfer direction and absolute amount", async () => {
    const incoming = { ...TRANSFER, affected_account_id: "bob.near" };
    const requests = stubApi({
      data: [incoming, { ...incoming, delta_amount: "-1", involved_account_id: "alice.near" }],
      meta: {},
    });
    const provider = await create("nearblocks");
    const transfers = await provider.getTokenTransfers!("bob.near", "near", {
      token: "wrap.near",
      limit: 2,
    });
    expect(transfers).toMatchObject([
      {
        ...WRAPPED,
        value: "300000000000000000000000",
        valueFormatted: "0.3",
        from: "intents.near",
        to: "bob.near",
        txHash: TRANSFER.transaction_hash,
        blockNumber: 225_088_781,
        timestamp: "2026-11-18T08:58:44.359Z",
      },
      {
        from: "bob.near",
        to: "alice.near",
        value: "1",
        valueFormatted: "0.000000000000000000000001",
      },
    ]);
    const url = new URL(requests[0]!.url);
    expect(url.pathname).toBe("/v3/accounts/bob.near/ft-txns");
    expect(url.searchParams.get("cause")).toBe("TRANSFER");
    expect(url.searchParams.get("contract")).toBe("wrap.near");
    expect(url.searchParams.get("limit")).toBe("2");
  });

  it("refuses to guess the scale for an unindexed token", async () => {
    stubApi({ data: [{ ...TRANSFER, meta: null }], meta: {} });
    const provider = await create("nearblocks");
    await expect(provider.getTokenTransfers!("wrap.near", "near")).rejects.toBeInstanceOf(
      ExplorerError,
    );
  });
});
