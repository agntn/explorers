import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { RateLimitError, UnsupportedChainError } from "../../src/core/errors.ts";
import { create } from "../../src/core/registry.ts";

const ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

function stubJSON(body: unknown) {
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function stubDetail({
  tx,
  receipt,
  block,
}: {
  readonly tx: Readonly<Record<string, string | null>>;
  readonly receipt: Readonly<Record<string, string>> | null;
  readonly block?: (signal?: AbortSignal | null) => Response;
}) {
  const fetch = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
    const action = new URL(String(request)).searchParams.get("action");
    if (action === "eth_getBlockByNumber" && block) return block(init?.signal);
    if (action === "eth_getTransactionByHash") return Response.json({ result: tx });
    if (action === "eth_getTransactionReceipt") return Response.json({ result: receipt });
    throw new Error(`Unexpected action: ${action}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("etherscan provider", () => {
  it("uses the unified V2 endpoint and chain ID", async () => {
    const fetch = stubJSON({ status: "1", message: "OK", result: "1000000000000000000" });
    const provider = await create("etherscan", {
      apiKey: "secret",
      baseUrl: "https://example.test/v2/api/",
      defaultChain: "base",
    });

    const balance = await provider.getBalance(ADDRESS);

    const requestUrl = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(`${requestUrl.origin}${requestUrl.pathname}`).toBe("https://example.test/v2/api");
    expect(requestUrl.searchParams.get("chainid")).toBe("8453");
    expect(requestUrl.searchParams.get("module")).toBe("account");
    expect(requestUrl.searchParams.get("action")).toBe("balance");
    expect(requestUrl.searchParams.get("apikey")).toBe("secret");
    expect(balance).toMatchObject({ chain: "base", balanceFormatted: "1", symbol: "ETH" });
  });

  it("maps V2 address token holdings", async () => {
    const fetch = stubJSON({
      status: "1",
      message: "OK",
      result: [
        {
          TokenAddress: "0x0000000000000000000000000000000000000001",
          TokenName: "Example Token",
          TokenSymbol: "EXT",
          TokenDivisor: "6",
          TokenQuantity: "1250000",
        },
      ],
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const tokens = await provider.getTokenBalances!(ADDRESS, "ethereum");

    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("action")).toBe(
      "addresstokenbalance",
    );
    expect(tokens).toEqual([
      {
        contract: "0x0000000000000000000000000000000000000001",
        name: "Example Token",
        symbol: "EXT",
        decimals: 6,
        balance: "1250000",
        balanceFormatted: "1.25",
      },
    ]);
  });

  it("maps V2 address token transfers and forwards the token filter", async () => {
    const fetch = stubJSON({
      status: "1",
      message: "OK",
      result: [
        {
          blockNumber: "18000000",
          timeStamp: "100",
          hash: "0xabc",
          from: "0x1111111111111111111111111111111111111111",
          to: "0x2222222222222222222222222222222222222222",
          value: "1250000",
          contractAddress: "0x0000000000000000000000000000000000000001",
          tokenName: "Example Token",
          tokenSymbol: "EXT",
          tokenDecimal: "6",
        },
      ],
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const transfers = await provider.getTokenTransfers!(ADDRESS, "ethereum", {
      token: "0x0000000000000000000000000000000000000001",
    });

    const params = new URL(String(fetch.mock.calls[0]?.[0])).searchParams;
    expect(params.get("action")).toBe("tokentx");
    expect(params.get("contractaddress")).toBe("0x0000000000000000000000000000000000000001");
    expect(transfers).toEqual([
      {
        contract: "0x0000000000000000000000000000000000000001",
        symbol: "EXT",
        name: "Example Token",
        decimals: 6,
        value: "1250000",
        valueFormatted: "1.25",
        from: "0x1111111111111111111111111111111111111111",
        to: "0x2222222222222222222222222222222222222222",
        txHash: "0xabc",
        blockNumber: 18_000_000,
        timestamp: new Date(100_000).toISOString(),
      },
    ]);
  });

  it("returns an empty transfer list for Etherscan's no-transactions response", async () => {
    stubJSON({ status: "0", message: "No transactions found", result: [] });
    const provider = await create("etherscan", { apiKey: "secret" });

    await expect(provider.getTokenTransfers!(ADDRESS, "ethereum")).resolves.toEqual([]);
  });

  it("returns complete block identity through the proxy API", async () => {
    stubJSON({
      jsonrpc: "2.0",
      id: 1,
      result: {
        number: "0x10",
        hash: "0xblock",
        parentHash: "0xparent",
        timestamp: "0x64",
        miner: "0xminer",
        gasLimit: "0x100",
        gasUsed: "0x80",
        baseFeePerGas: "0x7",
        transactions: ["0xtx1", "0xtx2"],
      },
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const block = await provider.getBlockInfo!(16, "ethereum");

    expect(block).toEqual({
      number: 16,
      hash: "0xblock",
      parentHash: "0xparent",
      timestamp: new Date(100_000).toISOString(),
      miner: "0xminer",
      gasUsed: "128",
      gasLimit: "256",
      txCount: 2,
      baseFee: "7",
    });
  });

  it("maps proxy metadata from verified source responses", async () => {
    stubJSON({
      status: "1",
      message: "OK",
      result: [
        {
          ABI: "[]",
          ContractName: "Proxy",
          CompilerVersion: "v0.8.30",
          SourceCode: "contract Proxy {}",
          Proxy: "1",
          Implementation: "0x0000000000000000000000000000000000000002",
        },
      ],
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    await expect(provider.getContractInfo(ADDRESS, "ethereum")).resolves.toMatchObject({
      isVerified: true,
      isProxy: true,
      implementationAddress: "0x0000000000000000000000000000000000000002",
    });
  });

  it("preserves API failures instead of returning partial contract data", async () => {
    vi.useFakeTimers();
    stubJSON({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
    const provider = await create("etherscan", { apiKey: "secret" });

    const pending = expect(provider.getContractInfo(ADDRESS, "ethereum")).rejects.toBeInstanceOf(
      RateLimitError,
    );
    await vi.runAllTimersAsync();
    await pending;
  });

  it.each([
    "Free API access is not supported for this chain. Please upgrade your plan.",
    "Sorry, it looks like you are trying to access an API Pro endpoint.",
  ])("classifies plan restrictions: %s", async (result) => {
    stubJSON({ status: "0", message: "NOTOK", result });
    const provider = await create("etherscan", { apiKey: "secret" });

    await expect(provider.getTokenBalances!(ADDRESS, "ethereum")).rejects.toMatchObject({
      name: "PlanRestrictedError",
      provider: "etherscan",
    });
  });

  it("classifies plan restrictions from JSON-RPC error envelopes", async () => {
    stubJSON({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32_000,
        message: "Sorry, it looks like you are trying to access an API Pro endpoint.",
      },
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    await expect(provider.getTokenBalances!(ADDRESS, "ethereum")).rejects.toMatchObject({
      name: "PlanRestrictedError",
      provider: "etherscan",
    });
  });

  it("returns an empty history for Etherscan's no-transactions response", async () => {
    stubJSON({ status: "0", message: "No transactions found", result: [] });
    const provider = await create("etherscan", { apiKey: "secret" });

    await expect(provider.getTxHistory(ADDRESS, "ethereum")).resolves.toEqual([]);
  });

  it("uses the block time on the transaction without another request", async () => {
    const fetch = stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x10", blockTimestamp: "0x5ec87bb7" },
      receipt: { status: "0x1" },
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const tx = await provider.getTxDetail!("0xabc");

    expect(tx.timestamp).toBe("2020-05-23T01:26:15.000Z");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reads a reverted transaction's time from its block on the requested chain", async () => {
    const fetch = stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x1fe1e512", blockHash: "0xblock" },
      receipt: { status: "0x0" },
      block: () => Response.json({ result: { hash: "0xblock", timestamp: "0x6b270934" } }),
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const tx = await provider.getTxDetail!("0xabc", "arbitrum");

    expect(tx).toMatchObject({ status: "failed", timestamp: "2026-12-19T22:46:12.000Z" });
    const params = new URL(String(fetch.mock.calls[2]?.[0])).searchParams;
    expect(Object.fromEntries(params)).toMatchObject({
      chainid: "42161",
      module: "proxy",
      action: "eth_getBlockByNumber",
      tag: "0x1fe1e512",
      boolean: "false",
    });
  });

  it("leaves pending transactions undated without asking for a block", async () => {
    const fetch = stubDetail({ tx: { hash: "0xabc", blockNumber: null }, receipt: null });
    const provider = await create("etherscan", { apiKey: "secret" });

    const tx = await provider.getTxDetail!("0xabc");

    expect(tx.status).toBe("pending");
    expect(tx).not.toHaveProperty("timestamp");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the transaction's own time when the receipt points to another block", async () => {
    const fetch = stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x10", blockHash: "0xold", blockTimestamp: "0x64" },
      receipt: { status: "0x1", blockHash: "0xnew" },
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    expect(await provider.getTxDetail!("0xabc")).toMatchObject({
      blockNumber: 16,
      timestamp: "1970-01-01T00:01:40.000Z",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["missing", () => Response.json({ result: null })],
    ["not found", () => new Response(null, { status: 404 })],
    ["replaced", () => Response.json({ result: { hash: "0xother", timestamp: "0x64" } })],
    ["undated", () => Response.json({ result: { hash: "0xblock", timestamp: "0x" } })],
    ["malformed", () => Response.json({ result: { hash: "0xblock", timestamp: ["0x64"] } })],
  ] as const)("keeps the transaction if its block is %s", async (_reason, block) => {
    const fetch = stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x10", blockHash: "0xblock" },
      receipt: { status: "0x1" },
      block,
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const tx = await provider.getTxDetail!("0xabc");

    expect(tx).toMatchObject({ hash: "0xabc", blockNumber: 16, status: "success" });
    expect(tx).not.toHaveProperty("timestamp");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      "server error",
      () => new Response(null, { status: 503 }),
      { name: "HTTPError", statusCode: 503 },
    ],
    ["rate limit", () => new Response(null, { status: 429 }), { name: "RateLimitError" }],
    [
      "plan restriction",
      () => Response.json({ error: { code: -1, message: "API Pro endpoint" } }),
      { name: "PlanRestrictedError" },
    ],
    ["empty response", () => new Response(null, { status: 204 }), { name: "ExplorerError" }],
  ] as const)("propagates a block lookup failure: %s", async (_reason, block, error) => {
    vi.useFakeTimers();
    stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x10" },
      receipt: { status: "0x1" },
      block,
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const pending = expect(provider.getTxDetail!("0xabc")).rejects.toMatchObject({
      ...error,
      provider: "etherscan",
    });
    await vi.runAllTimersAsync();
    await pending;
  });

  it("honors cancellation during the block lookup", async () => {
    const controller = new AbortController();
    stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x10" },
      receipt: { status: "0x1" },
      block: (signal) => {
        controller.abort();
        signal?.throwIfAborted();
        return Response.json({ result: null });
      },
    });
    const provider = await create("etherscan", { apiKey: "secret", signal: controller.signal });

    await expect(provider.getTxDetail!("0xabc")).rejects.toMatchObject({ code: "AbortError" });
  });

  it("does not return a partial result when cancellation races the block response", async () => {
    const controller = new AbortController();
    stubDetail({
      tx: { hash: "0xabc", blockNumber: "0x10" },
      receipt: { status: "0x1" },
      block: () => {
        controller.abort();
        return Response.json({ result: null });
      },
    });
    const provider = await create("etherscan", { apiKey: "secret", signal: controller.signal });

    await expect(provider.getTxDetail!("0xabc")).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each([
    ["selector-only calldata", "0xd0e30db0", true],
    ["empty calldata", "0x", false],
  ])("classifies %s in transaction details", async (_case, input, expected) => {
    stubDetail({
      tx: {
        hash: "0xabc",
        blockNumber: "0x10",
        blockTimestamp: "0x64",
        from: ADDRESS,
        to: "0x0000000000000000000000000000000000000001",
        value: "0x0",
        gasPrice: "0x3b9aca00",
        input,
      },
      receipt: { status: "0x1", gasUsed: "0x5208" },
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const transaction = await provider.getTxDetail!("0xabc", "ethereum");

    expect(transaction.isContractInteraction).toBe(expected);
  });

  it("names the contract a deployment created, from the list row and from the receipt", async () => {
    const created = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const row = {
      blockNumber: "6082465",
      timeStamp: "1533324504",
      from: ADDRESS,
      value: "0",
      gas: "2000000",
      gasUsed: "1500000",
      gasPrice: "5000000000",
      isError: "0",
      txreceipt_status: "1",
      input: "0x6080",
      confirmations: "1",
    };
    stubJSON({
      status: "1",
      message: "OK",
      result: [
        { ...row, hash: "0xdeploy", to: "", contractAddress: created },
        { ...row, hash: "0xcall", to: created, contractAddress: "" },
      ],
    });
    const provider = await create("etherscan", { apiKey: "secret" });

    const [deployment, call] = await provider.getTxHistory(ADDRESS, "ethereum");

    expect(deployment).toMatchObject({ hash: "0xdeploy", to: null, createdContract: created });
    expect(call).toMatchObject({ hash: "0xcall", to: created });
    expect(call?.createdContract).toBeUndefined();

    stubDetail({
      tx: {
        hash: "0xdeploy",
        blockNumber: "0x5cd0a1",
        blockTimestamp: "0x5b64acd8",
        from: ADDRESS,
        to: null,
        value: "0x0",
      },
      receipt: { status: "0x1", gasUsed: "0x16e360", contractAddress: created },
    });

    await expect(provider.getTxDetail!("0xdeploy", "ethereum")).resolves.toMatchObject({
      to: null,
      createdContract: created,
    });
  });

  it("rejects networks that the unified endpoint does not serve", async () => {
    await expect(create("etherscan", { apiKey: "secret", defaultChain: "fantom" })).rejects.toThrow(
      UnsupportedChainError,
    );
  });
});
