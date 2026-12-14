package main

import (
	"context"
	"sync"
)

// Cart is an in-memory cart shared by every request.
type Cart struct {
	mu    sync.Mutex
	items []string
}

// Add stores an item and returns the new item count.
func (c *Cart) Add(ctx context.Context, item string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() != nil {
		return len(c.items)
	}
	c.items = append(c.items, item)
	return len(c.items)
}
