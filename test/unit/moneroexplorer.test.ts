import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  NotFoundError,
  UnsupportedChainError,
  UnsupportedOperationError,
} from "../../src/core/errors.ts";
import { classifyInput } from "../../src/core/input.ts";
import { create } from "../../src/core/registry.ts";
import { resolveProvider } from "../../src/core/resolve.ts";

const hash = "d29c51c4354a396f370335035540fc94372bd277c2f65b50cc5bd2608a92c69c";
const parent = "cc64d29f62794dbb5309732f74447d88389198cfbf86a499bd5b4b5347bc43ae";
const tx = {
  tx_hash: "e4516854a5984eaf5f8750ac7af41d1e0b2c602a2297a673001e8c0af88eba11",
  block_height: 3_000_000,
  confirmations: 837_873,
  timestamp: 1_697_813_342,
  tx_fee: 710_080_000,
  coinbase: false,
  xmr_outputs: 0,
};

function reply(data: unknown) {
  return Response.json({ status: "success", data });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Monero Explorer", () => {
  it("pins the parent lookup to the hash at the requested height", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        reply({
          block_height: 3_000_000,
          hash,
          timestamp: tx.timestamp,
          size: 100_297,
          txs: [{ coinbase: true }, { coinbase: false }],
        }),
      )
      .mockResolvedValueOnce(reply({ prev_id: parent, nonce: 822_116_395 }));
    vi.stubGlobal("fetch", fetch);
    const provider = await create("moneroexplorer", { baseUrl: "https://example.org/api/" });
    expect(await provider.getBlockInfo(3_000_000)).toEqual({
      hash,
      parentHash: parent,
      number: 3_000_000,
      timestamp: "2023-10-20T14:49:02.000Z",
      size: 100_297,
      nonce: 822_116_395,
      txCount: 2,
      miner: "",
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://example.org/api/block/3000000",
      `https://example.org/api/rawblock/${hash}`,
    ]);
  });

  it("routes a bare hash and keeps the public fee without inventing a zero payment", async () => {
    expect(classifyInput(tx.tx_hash, "monero")).toBe("txhash");
    const provider = await create(resolveProvider(undefined, "monero", "txDetail"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(tx)));
    expect(await provider.getTxDetail(tx.tx_hash.toUpperCase())).toMatchObject({
      hash: tx.tx_hash,
      blockNumber: 3_000_000,
      status: "success",
      fee: "710080000",
      from: "",
      to: null,
      value: "",
      valueFormatted: "undisclosed",
    });
  });

  it("keeps the public miner reward in atomic units", async () => {
    const provider = await create("moneroexplorer");
    const reward = {
      ...tx,
      coinbase: true,
      xmr_outputs: 603_782_160_000,
      tx_fee: 0,
      tx_hash: "7f88a52afdab303ddb9d444cb5b53adb5a12c63a82e898a9d2db9f76dd1127f6",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(reward)));
    expect(await provider.getTxDetail(reward.tx_hash)).toMatchObject({
      value: "603782160000",
      valueFormatted: "0.60378216",
      fee: "0",
    });
  });

  it("distinguishes a miss, a malformed reply and a mismatched hash", async () => {
    const provider = await create("moneroexplorer");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ status: "fail", data: { title: "Cant find tx hash" } }),
        )
        .mockResolvedValueOnce(reply({}))
        .mockResolvedValueOnce(reply(tx)),
    );
    await expect(provider.getTxDetail(hash)).rejects.toThrow(NotFoundError);
    await expect(provider.getTxDetail(hash)).rejects.toThrow("Unexpected Monero");
    await expect(provider.getTxDetail(hash)).rejects.toThrow("different transaction");
  });

  it("refuses address reads, other chains and invalid identifiers before a request", async () => {
    const provider = await create("moneroexplorer");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(provider.getBalance("address")).rejects.toThrow(UnsupportedOperationError);
    await expect(provider.getTxHistory("address")).rejects.toThrow(UnsupportedOperationError);
    await expect(provider.getBlockInfo(1, "bitcoin")).rejects.toThrow(UnsupportedChainError);
    await expect(provider.getBlockInfo(-1)).rejects.toThrow("height");
    await expect(provider.getTxDetail("bad")).rejects.toThrow("hash");
    expect(fetch).not.toHaveBeenCalled();
  });
});
