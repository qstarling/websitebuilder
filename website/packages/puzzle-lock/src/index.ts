/**
 * @packageDocumentation
 * Puzzle-locked content: Markdown encrypted under a key derived from a game line. The editor makes a lock from the
 * owner's line (`createLock`, `sealContent`) and opens it again from a replay (`unlockKey`, `openContent`); a
 * published page opens it from the visitor's line (`unlock`). Without a passphrase this is a gate, not secrecy: anyone
 * who knows or finds the line, or the position in hidden-start mode, can read it.
 */
export { checkHeader, createLock, ITERATIONS, MAX_PLIES, MAX_START, openContent, sealContent, unlock, unlockKey } from './envelope.js';
export type { Attempt, LockEnvelope, LockHeader, LockKey, LockSpec } from './envelope.js';
export { LockError, type LockErrorCode } from './errors.js';
export { GAMES, loadRules, type Game, type GameRules, type Mode } from './rules/index.js';
