package server

import (
	"container/list"
	"context"
	"sync"
)

// budget is a weighted semaphore: holders take a share of a fixed size and wait,
// first come first served, until enough is free. The server uses it for memory,
// so one huge image waits for room while small ones need little.
type budget struct {
	mu      sync.Mutex
	size    int64
	used    int64
	waiters list.List // of *waiter, oldest first
}

type waiter struct {
	n     int64
	ready chan struct{}
}

func newBudget(size int64) *budget { return &budget{size: size} }

// clamp is n limited to the whole budget, so a share larger than it still runs
// (alone) instead of waiting forever.
func (b *budget) clamp(n int64) int64 { return max(1, min(n, b.size)) }

// acquire takes n (see clamp) and returns what to pass to release, or waits
// until it can. It gives up, holding nothing, when ctx is done.
func (b *budget) acquire(ctx context.Context, n int64) (int64, error) {
	n = b.clamp(n)
	b.mu.Lock()
	if b.waiters.Len() == 0 && b.used+n <= b.size {
		b.used += n
		b.mu.Unlock()
		return n, nil
	}
	w := &waiter{n: n, ready: make(chan struct{})}
	elem := b.waiters.PushBack(w)
	b.mu.Unlock()

	select {
	case <-w.ready:
		return n, nil
	case <-ctx.Done():
		b.mu.Lock()
		select {
		case <-w.ready:
			// Granted just as ctx ended: hand it back.
			b.used -= n
		default:
			b.waiters.Remove(elem)
		}
		// Either way the queue's head may fit now.
		b.wake()
		b.mu.Unlock()
		return 0, ctx.Err()
	}
}

// stats is how many wait, and how much of the budget is taken, for metrics.
func (b *budget) stats() (waiting int, used int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.waiters.Len(), b.used
}

// release returns n taken by acquire.
func (b *budget) release(n int64) {
	b.mu.Lock()
	b.used -= n
	b.wake()
	b.mu.Unlock()
}

// wake grants waiters in order while the oldest fits. b.mu must be held.
func (b *budget) wake() {
	for {
		front := b.waiters.Front()
		if front == nil {
			return
		}
		w := front.Value.(*waiter)
		if b.used+w.n > b.size {
			return
		}
		b.used += w.n
		b.waiters.Remove(front)
		close(w.ready)
	}
}
