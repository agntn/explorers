import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  ExplorerError,
  UnsupportedChainError,
  UnsupportedOperationError,
} from "../../src/core/errors.ts";
import { classifyInput } from "../../src/core/input.ts";
import { create } from "../../src/core/registry.ts";
import { resolveProvider } from "../../src/core/resolve.ts";

const transfer = {
  id: "EcgEiuw2ykXzXZC1bW6StgfoE4b1J2xbKMTBfEJ3cDy7",
  sender: "3P3YZHFDipU966ykqkmWART5524NgqGSnf5",
  recipient: "3P4eeU7v1LMHQFwwT2GW9W99c6vZyytHajj",
  height: 5_552_009,
  timestamp: "2026-12-28T14:14:13.883Z",
  type: 4,
  applicationStatus: "succeeded",
  amount: 24_002_458_200,
  assetId: "WAVES",
  fee: 500_000,
  feeAsset: "WAVES",
};
const genesis =
  "29gnRjk8urzqc9kvqaxAfr6niQTuTZnq7LXDAbd77nydHkvrTA4oepoMLsiPkJ8wj2SeFB5KXASSPmbScvBbfLiV";
const item = (data: unknown) => ({ __type: "transaction", data });

function replies(...bodies: readonly unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const body of bodies) fetch.mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Waves Data Service", () => {
  it("routes both ID lengths to detail and leaves addresses for sender history", async () => {
    expect(classifyInput(transfer.id, "waves")).toBe("txhash");
    expect(classifyInput(genesis, "waves")).toBe("txhash");
    expect(classifyInput(transfer.sender, "waves")).toBe("address");
    expect(resolveProvider(undefined, "waves", "txDetail")).toBe("waves");
    const fetch = replies(item(transfer));
    const provider = await create("waves", { baseUrl: "https://example.org/v0/" });
    expect(await provider.getTxDetail!(transfer.id)).toMatchObject({
      hash: transfer.id,
      blockNumber: transfer.height,
      timestamp: transfer.timestamp,
      from: transfer.sender,
      to: transfer.recipient,
      fee: "500000",
      value: "24002458200",
      valueFormatted: "240.024582",
      status: "success",
      raw: transfer,
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `https://example.org/v0/transactions/all/${transfer.id}`,
    );
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("accept")).toBe(
      "application/json;money-format=long",
    );
  });

  it("doesn't book a token transfer or a sponsored fee as WAVES", async () => {
    const asset = "DX6k17c8h6eFswoEDN9hkjkQkZ8yDtLy92SqziF2xnus";
    replies(item({ ...transfer, assetId: asset, feeAsset: asset }));
    const provider = await create("waves");
    const tx = await provider.getTxDetail!(transfer.id);
    expect(tx.value).toBe("0");
    expect(tx).not.toHaveProperty("fee");
    expect(tx.raw).toMatchObject({ assetId: asset, feeAsset: asset });
  });

  it("sums mass payments without rounding and counts only native dApp payments", async () => {
    const invocation = {
      ...transfer,
      type: 16,
      recipient: undefined,
      dApp: transfer.recipient,
      call: { function: "swap" },
      payment: [
        { assetId: "WAVES", amount: 9 },
        { assetId: "token", amount: 90 },
      ],
    };
    replies(
      item({
        ...transfer,
        type: 11,
        recipient: undefined,
        transfers: [{ amount: 9_007_199_254_740_991 }, { amount: 2 }],
      }),
      item(invocation),
      item({ ...invocation, applicationStatus: "script_execution_failed" }),
    );
    const provider = await create("waves");
    await expect(provider.getTxDetail!(transfer.id)).resolves.toMatchObject({
      value: "9007199254740993",
      to: null,
    });
    await expect(provider.getTxDetail!(transfer.id)).resolves.toMatchObject({
      value: "9",
      to: transfer.recipient,
      functionName: "swap",
      isContractInteraction: true,
    });
    await expect(provider.getTxDetail!(transfer.id)).resolves.toMatchObject({
      status: "failed",
      value: "0",
      fee: "500000",
    });
  });

  it("keeps sender and order across a cursor and skips the previous page", async () => {
    const fetch = replies(
      { __type: "list", data: [item(transfer)], isLastPage: false, lastCursor: "abc+/=" },
      { __type: "list", data: [item({ ...transfer, id: "next" })], isLastPage: true },
    );
    const provider = await create("waves");
    await expect(
      provider.getTxHistory(transfer.sender, "waves", { page: 2, limit: 1, sort: "asc" }),
    ).resolves.toMatchObject([{ hash: "next" }]);
    const url = new URL(String(fetch.mock.calls[1]?.[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sender: transfer.sender,
      after: "abc+/=",
      sort: "asc",
      limit: "1",
    });
  });

  it("rejects unrelated records, a missing cursor and decimal money", async () => {
    replies(
      item({ ...transfer, id: "other" }),
      item({ ...transfer, amount: 0.1 }),
      { __type: "list", data: [item(transfer)], isLastPage: true },
      { __type: "list", data: [item(transfer)], isLastPage: false },
    );
    const provider = await create("waves");
    await expect(provider.getTxDetail!(transfer.id)).rejects.toThrow(ExplorerError);
    await expect(provider.getTxDetail!(transfer.id)).rejects.toThrow(ExplorerError);
    await expect(provider.getTxHistory(transfer.recipient)).rejects.toThrow(/sender history/);
    await expect(provider.getTxHistory(transfer.sender)).rejects.toThrow(/cursor|stopped/);
  });

  it("refuses unavailable reads and invalid IDs before HTTP", async () => {
    const fetch = replies();
    const provider = await create("waves");
    await expect(provider.getBalance(transfer.sender)).rejects.toThrow(UnsupportedOperationError);
    await expect(provider.getTxDetail!(transfer.id, "bitcoin")).rejects.toThrow(
      UnsupportedChainError,
    );
    await expect(provider.getTxDetail!("../all")).rejects.toThrow(/txid/);
    await expect(provider.getTxHistory(transfer.sender, "waves", { endBlock: 1 })).rejects.toThrow(
      /block bounds/,
    );
    await expect(
      provider.getTxHistory(transfer.sender, "waves", { limit: 100, page: 11 }),
    ).rejects.toThrow(/1000/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
