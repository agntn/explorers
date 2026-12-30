---
name: explorers-balance
description: Check the native coin balance of an address on a named chain with @agntn/explorers. Use when a balance looks empty or a pending payment hasn't turned up yet.
compatibility: Requires Node.js matching the package's engines.node, the explorers CLI from @agntn/explorers on PATH and network access.
---

# Check an address balance

Ask for the chain if it's missing. The same address can hold ETH on Ethereum and nothing on Base. For tokens, use `explorers tokens --help` instead.

## Read one address

This Bitcoin example uses Mempool without an API key:

```bash
explorers balance 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa -c bitcoin -p mempool --json
```

For another chain, change the address and `-c` together. Drop `-p mempool` to let the CLI pick a provider.

## Read the result

Is the address empty? A timeout is a lousy accountant. If the command fails, report the error and leave the balance unknown. Only report zero after a successful read with `data.balance` equal to `"0"`.

Check `data.address` and `data.chain` before quoting `data.balanceFormatted` with `data.symbol`. Include `provider` and `data.fetchedAt` so a later read can be compared.

For Bitcoin on Mempool, `data.balance` is confirmed satoshis. `data.unconfirmed`, when present, is the pending change in satoshis. Keep it separate, even when it's negative.
