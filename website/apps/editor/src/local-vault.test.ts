import { describe, expect, it } from 'vitest';
import { committed } from './local-vault';

describe('committed', () => {
  it('rejects with the error that aborted the transaction, which a failed request sets only once it aborts', async () => {
    const transaction = { error: null } as { error: DOMException | null; onerror?(): void; onabort?(): void };
    const done = committed(transaction as unknown as IDBTransaction);
    // A failed request's error reaches the transaction first, before the transaction has an error of its own.
    transaction.onerror?.();
    transaction.error = new DOMException('full', 'QuotaExceededError');
    transaction.onabort?.();
    await expect(done).rejects.toMatchObject({ name: 'QuotaExceededError' });
  });
});
