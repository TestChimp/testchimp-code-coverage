import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { detectLanguage, makeScope, scanSource } from '../dist/index.js';
import { assertBodyChanged, assertIdChanged, assertSame, assertSigs, scan, sigs, unitBy } from './helpers.mjs';

const P = 'src/main/kotlin/com/acme/orders/Order.kt';

const FULL = `@file:JvmName("OrderKt")
package com.acme.orders

import org.springframework.stereotype.Service

typealias Handler = (Int) -> Unit

const val VERSION = "1"
val greeting = "hi"

val total: Int
    get() = 3

val Order.label: String
    get() = "x"

fun total(items: List<Item>, vararg tags: String): Money {
    val l = { x: Int -> x + 1 }
    fun local() = l(1)
    val o = object : Runnable {
        override fun run() {}
    }
    return Money(local())
}

fun String?.slugify(max: Int = 40): String = this ?: ""

expect fun platformName(): String

inline fun timed(block: () -> Unit) {
    block()
}

@Service
class OrderService(
    private val repo: Repo,
    val retries: Int = 3,
) : Base() {
    val cache = HashMap<String, Int>()

    init {
        println("ready")
    }

    constructor(id: String) : this(Repo(), 1) {
        println(id)
    }

    suspend fun refund(id: String, cents: Long): Boolean = true

    var discount: Int = 0
        get() = field + 1
        set(value) {
            field = value
        }

    val total: Int get() = 1

    val lazyV by lazy { 5 }

    abstract fun nobody()
}

class Order {
    companion object {
        fun of(x: Int) = Order()
    }
}

class Billing {
    companion object Factory {
        fun make() = Billing()
    }
}

object Registry {
    private val map = mutableMapOf<String, Int>()

    fun get() = map

    object Inner {
        fun get() = 1
    }
}

interface Repo {
    fun find(id: String): Item?

    fun dflt(id: String): Item? {
        return null
    }
}

abstract class Shape {
    abstract fun area(): Double

    fun name() = "shape"
}

enum class Status {
    OPEN,
    CLOSED {
        override fun describe() = "closed"
    };

    open fun describe() = ""
}
`;

test('kotlin: spring service, companion, object, extension, accessors, constructors', async () => {
  assert.equal(detectLanguage('x.kt'), 'kotlin');
  assert.equal(detectLanguage('src/main/kotlin/com/acme/Order.kt'), 'kotlin');
  await assertSigs(P, FULL, [
    'module <module>',
    'accessor total.get',
    'accessor Order.label.get',
    'function total(List,String[])',
    'function String.slugify(Int)',
    'function timed(()->Unit)',
    'class-init OrderService.<class-init>',
    'constructor OrderService.<init>(String)',
    'method OrderService.refund(String,Long)',
    'accessor OrderService.discount.get',
    'accessor OrderService.discount.set',
    'accessor OrderService.total.get',
    'method Order.Companion.of(Int)',
    'method Billing.Factory.make()',
    'class-init Registry.<class-init>',
    'method Registry.get()',
    'method Registry.Inner.get()',
    'method Repo.dflt(String)',
    'method Shape.name()',
    'class-init Status.<class-init>',
    'method Status.describe()',
  ]);
  const inv = await scan(P, FULL);
  assert.ok(inv.units.every((u) => u.packageName === 'com.acme.orders'));
});

test('kotlin: class-init spans init code, property initializers and primary-constructor parameters', async () => {
  const src = `package p

@Service
class Svc(
    val a: Int = 1,
    val b: String,
) {
    val x = 1

    fun f() = 1

    init {
        println()
    }
}
`;
  const ci = await unitBy('A.kt', src, 'Svc.<class-init>');
  // the annotation line (3) is no unit's code: the range starts at the class header
  assert.equal(ci.startLine, 4);
  assert.equal(ci.endLine, 14);
  const abs = ci.codeRelLines.map((r) => r + ci.startLine);
  assert.deepEqual(abs, [4, 5, 6, 7, 8, 12, 13, 14]);
  const f = await unitBy('A.kt', src, 'Svc.f()');
  assert.equal(f.startLine, 10);
  const inv = await scan('A.kt', src);
  for (const u of inv.units) {
    for (const r of u.codeRelLines) assert.notEqual(u.startLine + r, 3, `${u.signature} owns the annotation line`);
  }
});

test('kotlin: no class-init for a class with only a plain primary constructor or no primary constructor', async () => {
  const src = `class Plain(val a: Int)

class NoCtor {
    constructor(a: Int) {
        println(a)
    }

    constructor(a: String) : this(1)

    fun f() = 1
}

class Empty()
`;
  await assertSigs('A.kt', src, [
    'constructor NoCtor.<init>(Int)',
    'constructor NoCtor.<init>(String)',
    'method NoCtor.f()',
  ]);
});

test('kotlin: stability', async () => {
  const a = `package p

class S {
    fun price(items: List<Int>, rate: Int): Int {
        // original comment
        val xs = items.map { it * rate }
        return xs.sum()
    }
}
`;
  // ktlint reflow: wrapped params, trailing commas, semicolon, a changed comment
  const b = `package p

class S {
    fun price(
        items: List<Int>,
        rate: Int,
    ): Int {
        /* a different comment */
        val xs = items.map { it * rate };
        return xs.sum()
    }
}
`;
  await assertSame('A.kt', a, b, 'S.price(List,Int)');

  const lam = b.replace('it * rate', 'it * rate + 1');
  await assertBodyChanged('A.kt', b, lam, 'S.price(List,Int)');

  const wide = b.replace('rate: Int,', 'rate: Long,');
  await assertIdChanged('A.kt', b, 'S.price(List,Int)', wide, 'S.price(List,Long)');

  // nullability is not part of the identity: JVM overloads cannot differ by it
  const nullable = a.replace('rate: Int', 'rate: Int?').replace('items: List<Int>', 'items: List<Int>?');
  const ua = await unitBy('A.kt', a, 'S.price(List,Int)');
  const ub = await unitBy('A.kt', nullable, 'S.price(List,Int)');
  assert.equal(ua.functionId, ub.functionId);
  // generics and annotations are erased too
  const gen = a.replace('List<Int>', 'List<out Number>').replace('rate: Int', '@Valid rate: Int');
  assert.equal((await unitBy('A.kt', gen, 'S.price(List,Int)')).functionId, ua.functionId);
});

test('kotlin: .kts ignored', async () => {
  assert.equal(detectLanguage('build.gradle.kts'), null);
  assert.equal(detectLanguage('settings.gradle.kts'), null);
  assert.equal(detectLanguage('buildSrc/src/main/kotlin/conventions.kts'), null);
  assert.equal(await scanSource('build.gradle.kts', 'fun x() = 1\n'), null);
});

test('kotlin: when guard file warns', async () => {
  const src = `package p

fun before(x: Any) = 1

fun guarded(x: Any) = when (x) {
    is Int if x > 3 -> 1
    else -> 0
}

fun after() = 2
`;
  const warn = mock.method(console, 'warn', () => {});
  try {
    const inv = await scanSource('src/main/kotlin/p/Guard.kt', src);
    assert.deepEqual(inv.units.map((u) => u.signature), ['before(Any)']);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /src\/main\/kotlin\/p\/Guard\.kt/);
    // a file that parses cleanly does not warn
    await scanSource('Ok.kt', 'fun ok() = 1\n');
    assert.equal(warn.mock.callCount(), 1);
  } finally {
    warn.mock.restore();
  }
});

test('kotlin: inline fun is a unit', async () => {
  const src = `package p

inline fun <reified T> timed(block: () -> T): T {
    return block()
}

class A {
    inline fun twice(f: (Int) -> Unit) {
        f(1)
        f(2)
    }
}
`;
  await assertSigs('A.kt', src, ['function timed(()->T)', 'method A.twice((Int)->Unit)']);
  const u = await unitBy('A.kt', src, 'timed(()->T)');
  assert.equal(u.bodyStartRel, 0);
});

test('kotlin: expect and abstract are not units', async () => {
  const src = `package p

expect fun platform(): String

expect class Plat {
    fun name(): String
}

abstract class Shape {
    abstract fun area(): Double
    abstract val sides: Int
    fun describe() = "s"
}

interface Repo {
    fun find(id: String): String
    val size: Int
}

actual fun platform(): String = "jvm"
`;
  await assertSigs('A.kt', src, ['function platform()', 'method Shape.describe()']);
});

test('kotlin: extension and default params', async () => {
  const src = `package p

fun String?.slugify(max: Int = 40, vararg parts: String, sep: Char = '-'): String = this ?: ""

fun <T> List<T>?.second(f: (Int) -> Unit = {}, g: (a: Int, b: String) -> Boolean = { _, _ -> true }): T? = null

fun Map<String, List<Int>>.keysOf(op: String.(Int) -> Unit, h: ((Int) -> Unit)? = null): Set<String> = keys

class Box {
    fun List<String>.joined(vararg xs: Int) = ""
}
`;
  await assertSigs('A.kt', src, [
    'function String.slugify(Int,String[],Char)',
    'function List.second((Int)->Unit,(Int,String)->Boolean)',
    'function Map.keysOf(String.(Int)->Unit,(Int)->Unit)',
    'method Box.List.joined(Int[])',
  ]);
});

test('kotlin: expression body starts at 0, block body after a multi-line signature', async () => {
  const src = `package p

fun a() = 1

fun b(
    x: Int,
    y: Int,
): Int {
    return x + y
}

fun c(x: Int) =
    x + 1
`;
  assert.equal((await unitBy('A.kt', src, 'a()')).bodyStartRel, 0);
  assert.equal((await unitBy('A.kt', src, 'b(Int,Int)')).bodyStartRel, 3);
  assert.equal((await unitBy('A.kt', src, 'c(Int)')).bodyStartRel, 0);
});

/** Every unit of `src` keyed by its body text marker, so units are matched by content, not position. */
async function byMarker(src, markers) {
  const inv = await scan('A.kt', src);
  const out = {};
  for (const m of markers) {
    const hits = inv.units.filter((u) => src.split('\n').slice(u.startLine - 1, u.endLine).join('\n').includes(m));
    assert.equal(hits.length, 1, `marker ${m} matched ${hits.length} units`);
    out[m] = hits[0];
  }
  return out;
}

async function assertReorderStable(a, b, markers) {
  const ua = await byMarker(a, markers);
  const ub = await byMarker(b, markers);
  for (const m of markers) {
    assert.equal(ua[m].signature, ub[m].signature, `signature of ${m} changed on reorder`);
    assert.equal(ua[m].functionId, ub[m].functionId, `functionId of ${m} changed on reorder`);
    assert.equal(ua[m].bodyHash, ub[m].bodyHash, `bodyHash of ${m} changed on reorder`);
  }
  assert.notEqual(ua[markers[0]].functionId, ua[markers[1]].functionId);
}

test('kotlin: nullability overloads (@JvmName) take an order-independent discriminator and survive a swap', async () => {
  const a = `package p

class C {
    @JvmName("gNullable")
    fun g(a: String?) {
        println(2)
    }

    fun g(a: String) {
        println(1)
    }

    fun other() = 3
}
`;
  const b = `package p

class C {
    fun g(a: String) {
        println(1)
    }

    fun other() = 3

    @JvmName("gNullable")
    fun g(a: String?) {
        println(2)
    }
}
`;
  await assertSigs('A.kt', a, [
    'method C.g(String)@(String?);gNullable',
    'method C.g(String)@(String)',
    'method C.other()',
  ]);
  await assertReorderStable(a, b, ['println(2)', 'println(1)']);
});

test('kotlin: generic overloads and generic extensions survive a swap', async () => {
  const a = `package p

import kotlin.collections.List

class C {
    @JvmName("sumInts")
    fun sum(xs: List<Int>): Int = 1

    @JvmName("sumStrings")
    fun sum(xs: List<String>): Int = 2
}

@JvmName("headInts")
fun List<Int>.head(): Int = 3

@JvmName("headStrings")
fun List<String>.head(): Int = 4
`;
  const b = `package p

import kotlin.collections.List

@JvmName("headStrings")
fun List<String>.head(): Int = 4

class C {
    @JvmName("sumStrings")
    fun sum(xs: List<String>): Int = 2

    @JvmName("sumInts")
    fun sum(xs: List<Int>): Int = 1
}

@JvmName("headInts")
fun List<Int>.head(): Int = 3
`;
  await assertSigs('A.kt', a, [
    'method C.sum(List)@(List<Int>);sumInts',
    'method C.sum(List)@(List<String>);sumStrings',
    'function List.head()@List<Int>.();headInts',
    'function List.head()@List<String>.();headStrings',
  ]);
  await assertReorderStable(a, b, ['= 1', '= 2']);
  await assertReorderStable(a, b, ['= 3', '= 4']);
});

test('kotlin: member and extension with the same rendered name survive a swap', async () => {
  const a = `package p

class C {
    fun h(): Int = 1
}

fun C.h(): Int = 2
`;
  const b = `package p

fun C.h(): Int = 2

class C {
    fun h(): Int = 1
}
`;
  await assertSigs('A.kt', a, ['method C.h()@()', 'function C.h()@C.()']);
  await assertReorderStable(a, b, ['= 1', '= 2']);
});

test('kotlin: constructors that differ only by nullability survive a swap', async () => {
  const a = `package p

class K {
    constructor(a: String?) {
        println(1)
    }

    constructor(a: String) {
        println(2)
    }
}
`;
  const b = `package p

class K {
    constructor(a: String) {
        println(2)
    }

    constructor(a: String?) {
        println(1)
    }
}
`;
  await assertReorderStable(a, b, ['println(1)', 'println(2)']);
});

test('kotlin: truly indistinguishable duplicates still fall back to #2 by source order', async () => {
  const src = `package p

fun f(a: Int) = 1

fun f(a: Int) = 2
`;
  await assertSigs('A.kt', src, ['function f(Int)@(Int)', 'function f(Int)@(Int)#2']);
});

test('kotlin: non-colliding signatures carry no discriminator', async () => {
  await assertSigs('A.kt', `package p\n\nclass A {\n    fun f(x: Int?) = 1\n    fun g(x: List<String>) = 2\n}\n`, [
    'method A.f(Int)',
    'method A.g(List)',
  ]);
});

test('kotlin: nested and generic containers, generic-qualified types', async () => {
  const src = `package p

class Outer<T : Any>(val t: T) {
    class Nested {
        fun a() = 1

        class Deep {
            fun b() = 2
        }
    }

    inner class In {
        fun c() = 3
    }

    fun <R> map(f: (T) -> R): R = f(t)

    fun pairs(m: Map<String, List<Int>>, e: Map.Entry<String, Int>, a: Array<String>): Int = 1
}

class Pair<A, B> {
    fun swap(): Pair<B, A> = Pair()
}
`;
  await assertSigs('A.kt', src, [
    'method Outer.Nested.a()',
    'method Outer.Nested.Deep.b()',
    'method Outer.In.c()',
    'method Outer.map((T)->R)',
    'method Outer.pairs(Map,Map.Entry,Array)',
    'method Pair.swap()',
  ]);
});

test('kotlin: enum entries with bodies and class-init, interface defaults, suspend, operator, infix', async () => {
  const src = `package p

enum class Op(val sym: String) {
    PLUS("+") {
        override fun apply(a: Int, b: Int) = a + b
    },
    MINUS("-") {
        override fun apply(a: Int, b: Int) = a - b
    };

    abstract fun apply(a: Int, b: Int): Int
}

interface Greeter {
    fun greet(n: String): String = "hi $n"

    suspend fun later(n: String) {
        println(n)
    }
}

class Vec(val x: Int) {
    operator fun plus(o: Vec) = Vec(x + o.x)

    infix fun dot(o: Vec) = x * o.x

    operator fun get(i: Int): Int = x
}
`;
  await assertSigs('A.kt', src, [
    'class-init Op.<class-init>',
    'method Greeter.greet(String)',
    'method Greeter.later(String)',
    'method Vec.plus(Vec)',
    'method Vec.dot(Vec)',
    'method Vec.get(Int)',
  ]);
  // a body change inside an enum entry changes <class-init>, not a separate unit
  await assertBodyChanged('A.kt', src, src.replace('a + b', 'a + b + 0'), 'Op.<class-init>');
});

test('kotlin: property delegates and initializers feed class-init, accessors are units', async () => {
  const src = `package p

class A {
    val lazyV by lazy { 5 }

    val plain: Int = 1

    val noBacking: Int
        get() = 2

    var priv: Int = 0
        private set

    var both: Int = 0
        get() = field
        set(v) {
            field = v
        }

    val abstractish: Int
}

object Cfg {
    const val NAME = "x"
}

class OnlyDelegate {
    val d by lazy { 1 }
}

class Const {
    companion object {
        const val X = 1
    }
}
`;
  await assertSigs('A.kt', src, [
    'class-init A.<class-init>',
    'accessor A.noBacking.get',
    'accessor A.both.get',
    'accessor A.both.set',
    'class-init OnlyDelegate.<class-init>',
  ]);
});

test('kotlin: top-level properties are <module>, const and typealias are not', async () => {
  await assertSigs('A.kt', `package p\n\nconst val A = 1\ntypealias T = Int\nfun f() = 1\n`, ['function f()']);
  await assertSigs('A.kt', `package p\n\nval cfg = load()\nfun f() = 1\n`, ['module <module>', 'function f()']);
  // a function-valued property is just module code, never a unit
  await assertSigs('A.kt', `package p\n\nval h = { x: Int -> x }\n`, ['module <module>']);
});

test('kotlin: object expressions, lambdas, local functions roll into the enclosing unit', async () => {
  const src = `package p

class A {
    fun run(): Runnable {
        fun inner() = 1
        val l = { x: Int -> x + inner() }
        val f = fun(y: Int): Int { return y }
        return object : Runnable {
            override fun run() {
                println(l(1) + f(2))
            }
        }
    }

    val cb = object : Runnable {
        override fun run() {}
    }
}
`;
  await assertSigs('A.kt', src, ['method A.run()', 'class-init A.<class-init>']);
});

test('kotlin: file without a package has no packageName; package header with backticks', async () => {
  const none = await scan('A.kt', 'fun f() = 1\n');
  assert.equal(none.units[0].packageName, null);
  const withPkg = await scan('A.kt', '@file:Suppress("x")\npackage com.acme.`in`\n\nfun f() = 1\n');
  assert.equal(withPkg.units[0].packageName, 'com.acme.in');
});

test('kotlin: default excludes cover test and build directories', () => {
  const scope = makeScope([{ name: 'svc', sourceRoots: ['.'] }]);
  for (const p of [
    'src/test/kotlin/com/acme/OrderTest.kt',
    'build/generated/ksp/main/kotlin/com/acme/Gen.kt',
    'module/build/classes/Foo.kt',
  ]) {
    assert.equal(scope(p), null, `${p} should be out of scope`);
  }
  assert.ok(scope('src/main/kotlin/com/acme/Order.kt'));
  assert.ok(scope('src/main/kotlin/com/acme/Target.kt'));
});

test('kotlin: a trailing comma, comment and semicolon change nothing; a string edit does', async () => {
  const a = `package p\n\nfun f(a: Int, b: Int): String {\n    return "x $a" + b\n}\n`;
  const b = `package p\n\nfun f(\n    a: Int,\n    b: Int,\n): String {\n    // note\n    return "x $a" + b;\n}\n`;
  await assertSame('A.kt', a, b, 'f(Int,Int)');
  await assertBodyChanged('A.kt', a, a.replace('"x $a"', '"y $a"'), 'f(Int,Int)');
});

test('kotlin: sigs smoke', async () => {
  assert.deepEqual(await sigs('A.kt', 'fun f() = 1\n'), ['function f()']);
});
