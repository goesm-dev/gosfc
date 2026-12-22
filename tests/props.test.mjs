// The names a Props field is given by, and how a Go frontmatter reads its
// props (packages/vite/runtime/convert.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { propNames, propValue, readProps } from "../packages/vite/runtime/convert.js";

const zero = { Route: "", "display-name": "", Size: 0 };

test("propNames: key, camelized name and kebab-case name, shared by components of one type", () => {
  assert.deepEqual(propNames(zero), [
    ["Route", "route", "route"],
    ["display-name", "displayName", "display-name"],
    ["Size", "size", "size"],
  ]);
  assert.equal(propNames({ ...zero }), propNames(zero));
});

test("propValue: the key, then the name, then the kebab-case name", () => {
  const [route, display] = propNames(zero);
  assert.equal(propValue(route, { Route: "a", route: "b" }), "a");
  assert.equal(propValue(route, { route: "b" }), "b");
  assert.equal(propValue(display, { "display-name": "k" }), "k");
  assert.equal(propValue(display, { displayName: "c" }), "c");
  assert.equal(propValue(route, {}), undefined);
});

test("readProps: given values, then default tags, then the zero value", () => {
  const p = readProps(zero, { route: "/x", displayName: "n" }, { Size: "20", Route: "/default" });
  assert.deepEqual(p, { Route: "/x", "display-name": "n", Size: 20 });
});
