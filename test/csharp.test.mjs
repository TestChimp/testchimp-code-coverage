import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertBodyChanged, assertIdChanged, assertSame, assertSigs, unitBy } from './helpers.mjs';

test('csharp: controllers, properties, indexers, operators, records, partial and nested types', async () => {
  const src = `using System;
using Microsoft.AspNetCore.Mvc;

namespace Acme.Billing.Api;

[ApiController]
[Route("invoices")]
public partial class InvoicesController : ControllerBase
{
    private readonly IInvoiceService _svc;
    private static int _count = 0;

    static InvoicesController() { _count = 1; }
    public InvoicesController(IInvoiceService svc) { _svc = svc; }

    [HttpGet("{id}")]
    public async Task<ActionResult<Invoice?>> Get(Guid id, CancellationToken ct = default) => Ok(await _svc.Get(id, ct));

    public void Split(ref int a, out int b, params string[] rest) { b = a; int Local() => 1; Func<int> f = () => Local(); }

    public string Name { get; set; } = "x";
    public int Total { get => _count; private set { _count = value; } }
    public bool Empty => _count == 0;
    public int this[int i] { get { return i; } }
    public static InvoicesController operator +(InvoicesController a, InvoicesController b) => a;
    ~InvoicesController() { }
    partial void OnCreated();

    private class Audit { public void Write(string m) { } }
}

public record Money(decimal Amount, string Currency)
{
    public Money Add(Money other) => this with { Amount = Amount + other.Amount };
}

namespace Acme.Billing.Jobs
{
    public class Nightly { public void Run() { } }
}
`;
  await assertSigs('src/Billing.Api/Controllers/InvoicesController.cs', src, [
    'class-init InvoicesController.<class-init>',
    'constructor InvoicesController..ctor(IInvoiceService)',
    'method InvoicesController.Get(Guid,CancellationToken)',
    'method InvoicesController.Split(ref int,out int,params string[])',
    'accessor InvoicesController.Total.get',
    'accessor InvoicesController.Total.set',
    'accessor InvoicesController.Empty.get',
    'accessor InvoicesController.this[int].get',
    'method InvoicesController.operator +(InvoicesController,InvoicesController)',
    'method InvoicesController.~InvoicesController()',
    'method InvoicesController.Audit.Write(string)',
    'method Money.Add(Money)',
    'method Nightly.Run()',
  ]);
  const get = await unitBy('src/Billing.Api/Controllers/InvoicesController.cs', src, 'InvoicesController.Get(Guid,CancellationToken)');
  assert.equal(get.packageName, 'Acme.Billing.Api');
  const run = await unitBy('src/Billing.Api/Controllers/InvoicesController.cs', src, 'Nightly.Run()');
  assert.equal(run.packageName, 'Acme.Billing.Api.Acme.Billing.Jobs');
});

test('csharp: top-level statements (minimal APIs) are module code', async () => {
  const src = `var builder = WebApplication.CreateBuilder(args);\nvar app = builder.Build();\napp.MapGet("/health", () => "ok");\napp.Run();\n`;
  await assertSigs('src/Api/Program.cs', src, ['module <module>']);
});

const BASE = `namespace Acme;
public class Refunds {
    public Refund Issue(string orderId, long cents) {
        var o = _repo.Get(orderId);
        if (o == null) { throw new NotFoundException("order"); }
        return new Refund(orderId, cents);
    }
}
`;

test('csharp stability and identity', async () => {
  const fmt = `namespace Acme;
public class Refunds
{
    /// <summary>Issue a refund.</summary>
    public Refund Issue(string orderId,
                        long cents)
    {
        var o = _repo.Get(orderId); // fetch
        if (o == null)
        {
            throw new NotFoundException("order");
        }
        return new Refund(orderId, cents);
    }
}
`;
  await assertSame('Refunds.cs', BASE, fmt, 'Refunds.Issue(string,long)');
  await assertBodyChanged('Refunds.cs', BASE, BASE.replace('"order"', '"missing"'), 'Refunds.Issue(string,long)');
  await assertIdChanged('Refunds.cs', BASE, 'Refunds.Issue(string,long)', BASE.replace('long cents', 'int cents'), 'Refunds.Issue(string,int)');
  // nullable and generic decorations don't change identity
  const nullable = BASE.replace('string orderId', 'string? orderId');
  const u1 = await unitBy('Refunds.cs', BASE, 'Refunds.Issue(string,long)');
  const u2 = await unitBy('Refunds.cs', nullable, 'Refunds.Issue(string,long)');
  assert.equal(u1.functionId, u2.functionId);
});
