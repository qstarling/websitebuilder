/** Why a lock could not be made or opened. */
export type LockErrorCode =
  /** A start position the game's rules refuse. */
  | 'invalid-position'
  /** A move that is not legal in its position, or not in its canonical spelling. */
  | 'illegal-move'
  /** A line with a different number of plies than the lock's. */
  | 'wrong-length'
  /** A passphrase missing where the lock needs one, or given where it has none. */
  | 'passphrase'
  /** The content did not authenticate: a wrong line, start or passphrase, or an envelope changed after sealing. */
  | 'wrong-solution'
  /** Markdown too long to seal. */
  | 'too-large'
  /** An envelope version or key derivation this code does not know. */
  | 'unsupported'
  /** Any other input outside what the format allows. */
  | 'invalid-input';

export class LockError extends Error {
  readonly code: LockErrorCode;

  constructor(code: LockErrorCode, message: string) {
    super(message);
    this.name = 'LockError';
    this.code = code;
  }
}
