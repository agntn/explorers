/** The longest real identifier, a Cardano address, is 103 characters. */
export const IDENTIFIER_MAX = 128;
export const BLOCK_MAX = 2_000_000_000;

/**
 * An address, an ENS name or a hash as the chains spell them: letters, digits, dots, dashes,
 * underscores and colons. Nothing that could be a path, a query or markup. The page checks it
 * before a request goes out and the worker checks it again.
 */
export function isIdentifier(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= IDENTIFIER_MAX &&
    /^[\w.:-]+$/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}
