import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertBodyChanged, assertIdChanged, assertSame, assertSigs, unitBy } from './helpers.mjs';

const P = 'services/orders/src/main/java/com/acme/orders/OrderService.java';

test('java: spring service, overloads, inner/anonymous classes, records, enums, interfaces', async () => {
  const src = `package com.acme.orders;

import java.util.List;
import org.springframework.stereotype.Service;

@Service
public class OrderService {
  private static final int LIMIT = 10;
  private final OrderRepository repo;

  public OrderService(OrderRepository repo) { this.repo = repo; }

  @Transactional
  public <T> List<Order> find(final @NotNull List<String> ids, int[] flags, String... tags) {
    Runnable r = () -> log(ids);
    new Thread(new Runnable() { public void run() { r.run(); } }).start();
    return repo.findAll(ids);
  }

  public Order find(String id) { return repo.findById(id).orElseThrow(); }

  abstract static class Base { abstract void go(); void stop() {} }

  record Refund(String orderId, long cents) {
    Refund { if (cents < 0) throw new IllegalArgumentException(); }
    boolean partial() { return cents > 0; }
  }

  enum Status { OPEN { boolean done() { return false; } }, CLOSED; boolean terminal() { return this == CLOSED; } }

  interface Hook { default void before() {} void after(); }
}
`;
  await assertSigs(P, src, [
    'class-init OrderService.<class-init>',
    'constructor OrderService.<init>(OrderRepository)',
    'method OrderService.find(List,int[],String[])',
    'method OrderService.find(String)',
    'method OrderService.Base.stop()',
    'constructor OrderService.Refund.<init>(String,long)',
    'method OrderService.Refund.partial()',
    'class-init OrderService.Status.<class-init>',
    'method OrderService.Status.terminal()',
    'method OrderService.Hook.before()',
  ]);
  const u = await unitBy(P, src, 'OrderService.find(String)');
  assert.equal(u.packageName, 'com.acme.orders');
});

const BASE = `package com.acme.orders;
public class Refunds {
  public Refund refund(String orderId, long cents) {
    Order o = repo.get(orderId);
    if (o == null) { throw new NotFound("order"); }
    return new Refund(orderId, cents);
  }
}
`;

test('java stability: formatting and comments', async () => {
  const fmt = `package com.acme.orders;
public class Refunds {
  /** Refunds an order. */
  public Refund refund(String orderId,
                       long cents)
  {
    Order o = repo.get(orderId); // fetch
    if (o == null) {
      throw new NotFound("order");
    }
    return new Refund(orderId, cents);
  }
}
`;
  await assertSame('Refunds.java', BASE, fmt, 'Refunds.refund(String,long)');
});

test('java identity and change', async () => {
  await assertBodyChanged('Refunds.java', BASE, BASE.replace('"order"', '"missing order"'), 'Refunds.refund(String,long)');
  await assertBodyChanged('Refunds.java', BASE, BASE.replace('public Refund refund', '@Audited public Refund refund'), 'Refunds.refund(String,long)');
  await assertIdChanged('Refunds.java', BASE, 'Refunds.refund(String,long)', BASE.replace('long cents', 'int cents'), 'Refunds.refund(String,int)');
  // generics and annotations don't affect identity
  const generic = BASE.replace('String orderId', '@NonNull final String orderId');
  await assertBodyChanged('Refunds.java', BASE, generic, 'Refunds.refund(String,long)');
});
