---
name: explorers-transaction
description: Inspect one transaction by hash on a named chain with @agntn/explorers. Use to check confirmation status, a fee or the amount sent to a particular output.
compatibility: Requires Node.js matching the package's engines.node, the explorers CLI from @agntn/explorers on PATH and network access.
---

# Inspect one transaction

Start with the chain and transaction ID. An address gets a history instead. On Arweave the two look alike, so pass `-m detail` to make the choice explicit.

## Check the receipt

This Bitcoin transaction carries a love note. Mempool needs no API key to read it:

```bash
explorers tx 8bae12b5f4c088d940733dcd1455efc6a3a69cf9340e17a981286d3778615684 -c bitcoin -p mempool -m detail --json
```

For another chain, replace the hash and `-c` together and omit `-p mempool`. If the lookup fails, report the error. A missing record doesn't mean the transaction failed.

Match `data.hash` to the request. Report the chain, `provider` and `data.status`. For a pending transaction, don't quote a block height.

## Read the amounts

On Bitcoin through Mempool, `data.value` and `data.fee` are satoshis. Here the first non-OP_RETURN output gets 200,000 sat (`data.valueFormatted` is `"0.002"` BTC), the fee is 20,000 sat and the note is in `data.opReturn[0].text`.

More than one output? `data.to` and `data.value` describe just one. Don't use that amount as the transaction total or assume the output isn't change.
