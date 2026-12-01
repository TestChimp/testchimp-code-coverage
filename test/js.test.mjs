import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertBodyChanged, assertIdChanged, assertSame, assertSigs, scan, sigs, unitBy } from './helpers.mjs';

test('react: function, memo, forwardRef, default and class components, hooks roll in', async () => {
  const src = `
import { memo, forwardRef, useEffect, useCallback } from 'react';
export function Cart({ items, onCheckout }: CartProps) {
  useEffect(() => { track('cart'); }, []);
  const total = useCallback(() => items.length, [items]);
  return <button onClick={() => onCheckout(total())}>Pay</button>;
}
export const Price = memo(({ amount }: { amount: number }) => <span>{amount}</span>);
export const Input = forwardRef<HTMLInputElement, Props>(function Input(props, ref) { return <input ref={ref} {...props} />; });
export const Badge = memo(forwardRef((props: BadgeProps, ref) => <b ref={ref} />));
export function useCart(id: string) { return useQuery(['cart', id], () => fetchCart(id)); }
export default function () { return <Cart items={[]} onCheckout={() => {}} />; }
class Legacy extends React.Component<P> { state = { open: false }; toggle = () => this.setState({ open: true }); render() { return null; } }
`;
  await assertSigs('web/components/Cart.tsx', src, [
    'function Cart({items, onCheckout}: CartProps)',
    'function Price({amount}: { amount: number })',
    'function Input(props, ref)',
    'function Badge(props: BadgeProps, ref)',
    'function useCart(id: string)',
    'function default()',
    'class-init Legacy.<class-init>',
    'method Legacy.toggle()',
    'method Legacy.render()',
  ]);
});

test('next: app router page, route handlers, server actions, directives, edge runtime', async () => {
  const page = `
export default async function CheckoutPage({ params }: { params: { id: string } }) {
  const order = await getOrder(params.id);
  return <Checkout order={order} />;
}
export const metadata = { title: 'Checkout' };
`;
  await assertSigs('app/checkout/[id]/page.tsx', page, [
    'function CheckoutPage({params}: { params: { id: string } })',
    'module <module>',
  ]);

  const route = `export const runtime = 'edge';\nexport async function GET(req: Request) { return Response.json({}); }\nexport async function POST(req: Request) { return new Response(null); }\n`;
  const inv = await scan('app/api/orders/route.ts', route);
  assert.equal(inv.edgeRuntime, true);
  assert.deepEqual(inv.units.map((u) => u.signature).sort(), ['<module>', 'GET(req: Request)', 'POST(req: Request)'].sort());

  const actions = `'use server';\nexport async function placeOrder(cartId: string, opts?: PlaceOrderOpts) { await db.order.create({}); }\n`;
  const a = await scan('app/checkout/actions.ts', actions);
  assert.equal(a.directive, 'use server');
  assert.deepEqual(a.units.map((u) => u.signature), ['placeOrder(cartId: string, opts?: PlaceOrderOpts)']);

  const client = `"use client"\nimport x from 'y'\nexport function Form() { return null }\n`;
  const c = await scan('app/checkout/Form.tsx', client);
  assert.equal(c.directive, 'use client');
  assert.deepEqual(c.units.map((u) => u.signature), ['Form()']);
});

test('angular: components, services, signals, inline templates, functional guards', async () => {
  const src = `
import { Component, Injectable, computed, signal, inject } from '@angular/core';
@Component({ selector: 'app-cart', standalone: true, template: \`<ul><li *ngFor="let i of items()">{{ i }}</li></ul>\` })
export class CartComponent implements OnInit {
  items = signal<string[]>([]);
  total = computed(() => this.items().length);
  @Input() title = '';
  constructor(private readonly cart: CartService) {}
  ngOnInit(): void { this.cart.load(); }
  @HostListener('window:resize') onResize() { this.layout(); }
  get empty() { return this.items().length === 0; }
}
@Injectable({ providedIn: 'root' })
export class CartService { private http = inject(HttpClient); load() { return this.http.get('/api/cart'); } }
export const authGuard: CanActivateFn = (route, state) => inject(Auth).isLoggedIn();
`;
  await assertSigs('src/app/cart/cart.component.ts', src, [
    'template CartComponent.<template>',
    'class-init CartComponent.<class-init>',
    'method CartComponent.total()',
    'constructor CartComponent.constructor(cart: CartService)',
    'method CartComponent.ngOnInit()',
    'method CartComponent.onResize()',
    'accessor CartComponent.get empty()',
    'class-init CartService.<class-init>',
    'method CartService.load()',
    'function authGuard(route, state)',
  ]);
});

test('angular: external template files', async () => {
  const a = '<div class="cart">\n  <!-- items -->\n  <app-item *ngFor="let i of items" [item]="i"></app-item>\n</div>\n';
  const b = '<div   class="cart">\n  <app-item *ngFor="let i of items"   [item]="i"></app-item>\n\n</div>';
  const c = '<div class="cart">\n  <app-item *ngFor="let i of items" [item]="i" (click)="pick(i)"></app-item>\n</div>\n';
  await assertSame('src/app/cart/cart.component.html', a, b, '<template>');
  await assertBodyChanged('src/app/cart/cart.component.html', a, c, '<template>');
});

test('node: express callbacks, nest controllers, commonjs exports, object-literal apis', async () => {
  const express = `
const router = express.Router();
router.get('/orders/:id', auth, async (req, res) => { res.json(await svc.get(req.params.id)); });
router.post('/orders', async (req, res) => { res.status(201).end(); });
app.use((err, req, res, next) => { res.status(500).end(); });
module.exports = router;
exports.handler = async function (event) { return 1; };
export const api = { get(id) { return fetch(id); }, post: async (body) => body, nested: { deep: () => 1 } };
`;
  await assertSigs('server/routes/orders.js', express, [
    'module <module>',
    "callback router.get('/orders/:id')(req, res)",
    "callback router.post('/orders')(req, res)",
    'callback app.use()(err, req, res, next)',
    'function exports.handler(event)',
    'method api.get(id)',
    'method api.post(body)',
    'method api.nested.deep()',
  ]);

  const nest = `
@Controller('orders')
export class OrdersController {
  constructor(private readonly svc: OrdersService) {}
  @Get(':id') async find(@Param('id') id: string): Promise<Order> { return this.svc.find(id); }
  @Post() create(@Body() dto: CreateOrderDto) { return this.svc.create(dto); }
}
`;
  await assertSigs('src/orders/orders.controller.ts', nest, [
    'class-init OrdersController.<class-init>',
    'constructor OrdersController.constructor(svc: OrdersService)',
    'method OrdersController.find(id: string)',
    'method OrdersController.create(dto: CreateOrderDto)',
  ]);
});

test('ts: overload signatures, abstract members, types and enums', async () => {
  const src = `
export interface A { x(): void }
export type B = { y: number };
export function parse(v: string): number;
export function parse(v: number): number;
export function parse(v: any) { return Number(v); }
export abstract class Repo<T> { abstract find(id: string): T; save(t: T) { return t; } }
export enum Color { Red, Green }
declare module 'x' { export function z(): void }
`;
  await assertSigs('src/util.ts', src, [
    'function parse(v: any)',
    'method Repo.save(t: T)',
    'module <module>',
  ]);
});

test('collisions get ordinal suffixes', async () => {
  const src = `if (a) { router.get('/x', (req, res) => 1); }\nrouter.get('/x', (req, res) => 1);\nrouter.get('/x', (req, res) => 2);\n`;
  const s = await sigs('r.js', src);
  assert.ok(s.includes("callback router.get('/x')(req, res)"));
  assert.ok(s.includes("callback router.get('/x')(req, res)#2"));
});

const BASE = `import { db } from './db';

export async function placeOrder(cartId: string, opts?: { express?: boolean }) {
  const cart = await db.cart.find(cartId);
  if (!cart) throw new Error('missing cart');
  const items = cart.items.map(i => ({ id: i.id, qty: i.qty }));
  return db.order.create({ items, express: opts?.express ?? false });
}

export function other() { return 1; }
`;

test('stability: prettier-style reformatting keeps id and body hash', async () => {
  const reformatted = `import { db } from "./db"

// Places an order.
export async function placeOrder(
  cartId: string,
  opts?: { express?: boolean },
) {
  const cart = await db.cart.find(cartId)
  if (!cart) throw new Error("missing cart")
  const items = cart.items.map((i) => ({
    id: i.id,
    qty: i.qty,
  }))
  /* create */
  return db.order.create({ items, express: opts?.express ?? false, })
}

export function other() { return 1 }
`;
  await assertSame('app/actions.ts', BASE, reformatted, 'placeOrder(cartId: string, opts?: { express?: boolean })');
});

test('stability: edits elsewhere in the file do not change a unit', async () => {
  const edited = BASE.replace('return 1;', 'return 2;').replace("import { db } from './db';", "import { db, log } from './db';");
  await assertSame('app/actions.ts', BASE, edited, 'placeOrder(cartId: string, opts?: { express?: boolean })');
  await assertBodyChanged('app/actions.ts', BASE, edited, 'other()');
});

test('stability: real changes change the body hash', async () => {
  const sig = 'placeOrder(cartId: string, opts?: { express?: boolean })';
  await assertBodyChanged('app/actions.ts', BASE, BASE.replace('?? false', '?? true'), sig);
  await assertBodyChanged('app/actions.ts', BASE, BASE.replace("'missing cart'", "'no cart'"), sig);
  await assertBodyChanged('app/actions.ts', BASE, BASE.replace('i.qty }', 'i.qty * 2 }'), sig); // inside closure
});

test('identity: parameter type change, rename and move change the id', async () => {
  const sig = 'placeOrder(cartId: string, opts?: { express?: boolean })';
  await assertIdChanged('app/actions.ts', BASE, sig, BASE.replace('cartId: string', 'cartId: number'), 'placeOrder(cartId: number, opts?: { express?: boolean })');
  await assertIdChanged('app/actions.ts', BASE, sig, BASE.replace('placeOrder', 'submitOrder'), 'submitOrder(cartId: string, opts?: { express?: boolean })');
  const a = await unitBy('app/actions.ts', BASE, sig);
  const b = await unitBy('app/orders/actions.ts', BASE, sig);
  assert.notEqual(a.functionId, b.functionId);
  assert.equal(a.bodyHash, b.bodyHash);
});

test('stability: default values change the body, not the identity', async () => {
  const a = `export function f(a = 1, { b = 2 }: Opts) { return a; }`;
  const b = `export function f(a = 5, { b = 3 }: Opts) { return a; }`;
  await assertBodyChanged('f.ts', a, b, 'f(a, {b}: Opts)');
});

test('stability: decorator change changes the method body; method edit leaves <class-init>', async () => {
  const a = `@Controller('o') export class C { @Get(':id') find(id: string) { return 1; } total = 0; }`;
  const b = `@Controller('o') export class C { @Get(':key') find(id: string) { return 1; } total = 0; }`;
  const c = `@Controller('o') export class C { @Get(':id') find(id: string) { return 2; } helper() {} total = 0; }`;
  await assertBodyChanged('c.ts', a, b, 'C.find(id: string)');
  await assertSame('c.ts', a, c, 'C.<class-init>');
  await assertBodyChanged('c.ts', a, a.replace('total = 0', 'total = 1'), 'C.<class-init>');
});

test('stability: adding a function does not change <module>', async () => {
  const a = `const limit = 10;\nexport function f() { return limit; }\n`;
  const b = `const limit = 10;\nexport function f() { return limit; }\nexport const g = () => 2;\n`;
  await assertSame('m.ts', a, b, '<module>');
  await assertBodyChanged('m.ts', a, a.replace('10', '20'), '<module>');
});

test('line ranges and code lines', async () => {
  const u = await unitBy('app/actions.ts', BASE, 'placeOrder(cartId: string, opts?: { express?: boolean })');
  assert.equal(u.startLine, 3);
  assert.equal(u.endLine, 8);
  assert.deepEqual(u.codeRelLines, [0, 1, 2, 3, 4, 5]);
  assert.equal(u.functionId.length, 32);
});
