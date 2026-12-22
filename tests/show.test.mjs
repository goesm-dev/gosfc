// show (packages/vite/runtime/handles.js): what a template is shown of a value
// from Go, which is the value shown before where the two are equal.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { reactive } from "vue";

// The goesm runtime, of which show uses the conversion of a Go object: the
// class Account stands for a struct type with methods.
const runtime = `
export const Kind = { Struct: 25 };
export class Account {
  constructor(owner, parent) { this.owner = owner; this.parent = parent; }
  Label() { return "#" + this.owner; }
}
export const classTypes = new Map([[Account, { kind: Kind.Struct }]]);
export const goToJS = (t, h) => ({ owner: h.owner, parent: h.parent });
`;
registerHooks({
  resolve: (id, context, next) => (id.startsWith("gosfc:goesm/") ? { url: "data:text/javascript," + encodeURIComponent(runtime), shortCircuit: true } : next(id, context)),
});
const { show, unview } = await import("../packages/vite/runtime/handles.js");
const { Account } = await import("gosfc:goesm/runtime.ts");

const list = () => [
  { id: "a", n: 1, tags: ["x"], due: { date: "1" } },
  { id: "b", n: 2, tags: [], due: null },
  { id: "c", n: 3, tags: ["y", "z"], due: undefined },
];

// again shows next where before was shown.
const again = (next, before) => show(next, undefined, before);

test("an equal value is the value shown before", () => {
  const before = show(list());
  assert.equal(again(list(), before), before);
  for (const make of [() => new Date(5), () => new Date(NaN), () => new Uint8Array([1, 2]), () => new Map([[1, "a"]]), () => ({}), () => [], () => [undefined, null, NaN]]) {
    const v = make();
    assert.equal(again(make(), v), v);
    assert.equal(again({ v: make() }, { v }).v, v);
  }
});

test("a changed value is a new one that holds the unchanged parts of the old", () => {
  const before = show(list());
  const next = list();
  next[1].tags.push("new");
  const now = again(next, before);
  assert.deepEqual(now, next);
  assert.notEqual(now, before);
  assert.deepEqual(
    now.map((x, i) => x === before[i]),
    [true, false, true],
  );
  assert.equal(again({ ...list()[0], n: 5 }, before[0]).due, before[0].due);
  // Different in one place only, also where a key or an item is missing.
  for (const [x, y] of [
    [{ a: 1 }, { a: 1, b: undefined }],
    [{ a: undefined }, { b: undefined }],
    [[1, 2], [1]],
    [[undefined], []],
    [[], {}],
    [{ 0: 1 }, [1]],
    [0, -0],
    [new Date(1), new Date(2)],
    [new Uint8Array([1]), new Uint8Array([2])],
    [new Map([[1, "a"]]), new Map([[2, "a"]])],
    [new Map([[1, undefined]]), new Map([[2, undefined]])],
    [null, {}],
  ]) {
    assert.ok(Object.is(again(x, y), x), `${JSON.stringify([x, y])}`);
    assert.ok(Object.is(again(y, x), y), `${JSON.stringify([y, x])}`);
  }
});

test("items that moved are the old items", () => {
  const before = show(list());
  const [a, b, c] = before;
  const check = (next, want) => {
    const now = again(next, before);
    assert.equal(now.length, want.length);
    now.forEach((x, i) => (want[i] ? assert.equal(x, want[i]) : assert.ok(!before.includes(x))));
  };
  check(list().reverse(), [c, b, a]);
  check(list().slice(1), [b, c]);
  check([{ id: "new", n: 0 }, ...list()], [null, a, b, c]);
  // Two items with one ID: the second is not the first.
  const twice = [{ id: "a", n: 1 }, { id: "a", n: 2 }];
  assert.deepEqual(again([twice[1], twice[0]], show(twice)), [twice[1], twice[0]]);
});

test("a value of JavaScript that Go holds stays the same object", () => {
  // It may be written through (v-model) and followed (reactive), and the ABI
  // passes it as it is.
  const state = reactive({ name: "x" });
  assert.equal(again(state, { name: "x" }), state);
  assert.equal(again({ state }, { state: { name: "x" } }).state, state);
  const other = { name: "x" };
  assert.equal(again(other, state), other);
  const items = reactive([1]);
  assert.equal(again(items, [1]), items);
  class Point {}
  const p = new Point();
  assert.equal(again(p, new Point()), p);
});

test("a Go object is shown as a view, again as the same one while its fields are equal", () => {
  const calls = [];
  const host = { changed: () => calls.push(1) };
  const parent = new Account("p", null);
  const acct = new Account("x", null);
  const before = show([acct], host);
  assert.deepEqual({ ...before[0] }, { owner: "x", parent: null });
  assert.equal(before[0].Label(), "#x");
  assert.equal(calls.length, 1);
  assert.equal(unview(before[0]), acct);
  assert.equal(show([acct], host, before), before);
  // Another object with equal fields is another object.
  assert.equal(unview(show([new Account("x", null)], host, before)[0]) === acct, false);
  acct.owner = "y";
  const renamed = show([acct], host, before);
  assert.equal(renamed[0].owner, "y");
  assert.equal(before[0].owner, "x");
  // A view that leads to another object may be out of date there.
  acct.parent = parent;
  const child = show([acct], host, renamed);
  assert.equal(child[0].parent.owner, "p");
  parent.owner = "q";
  assert.equal(show([acct], host, child)[0].parent.owner, "q");
});
