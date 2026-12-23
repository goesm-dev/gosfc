// Go objects in templates.
//
// goesm's JS calling ABI copies a struct to a plain object with its fields
// converted, but hands out a pointer to a struct type with methods as the
// Go object itself, a handle (goesm docs/js-exports.md): its methods are
// callable, and its fields hold Go's own representation under their Go names
// (a Go string is not a JS string; a json or js tag names nothing). A
// template reading {{ Get().x }} of such a pointer would read undefined.
//
// What a template receives from Go (a binding's value, the result of a Go
// function it calls) is therefore shown with every handle in it replaced by
// a view: a plain object of the handle's fields as the ABI converts a struct
// (named by their js or json tags, values converted), whose non-enumerable
// methods call the handle's. A view passed back to Go (an event handler's
// argument, a prop of a child component written in Go), also in an array or
// a plain object, is the handle again, so Go receives its own object.
// The fields of a view are read when the view is made, a snapshot like any
// other binding value; a field holding another handle is a view made when it
// is read, so cyclic structures cost nothing until they are read. A method
// call reports a change like any other Go call.
//
// The conversion copies: reading an unchanged Go value twice gives two
// objects that Vue takes for different values. show therefore takes what the
// same place showed before and gives that again where it is equal: a list in
// which one item changed is a new array of the old items and a new one.
//
// The conversion is goesm's (goToJS of the struct type with the handles
// kept, and classTypes for the type of a Go object), from the goesm runtime
// the components' modules import.

import { Kind, classTypes } from "gosfc:goesm/@goesm/runtime/index.ts";
import * as jsabi from "gosfc:goesm/@goesm/runtime/jsabi.ts";

const { goToJS } = jsabi;

const VIEW = Symbol("gosfc handle");
let views = false; // whether a view was made, for unview

/**
 * Whether Vue leaves x as it is: a component's public instance or what it
 * exposes (the value of a template ref), or an object marked raw. Its proxy
 * looks like a plain object, whose keys lead to Vue's internals of the
 * component in a build.
 * @param {object} x
 */
const isRaw = (x) => x.__v_skip === true;

/**
 * Whether x is one of Vue's proxies (reactive, readonly): an object of a
 * js.Value, which is followed and written through and is shown as it is.
 * @param {object} x
 */
const isProxy = (x) => x.__v_raw !== undefined;

/**
 * What a binding belongs to: changed is called after each call of a Go
 * function, which may have changed Go state.
 * @typedef {{ changed: () => void }} Host
 */

/**
 * Whether x is a JavaScript function that Go holds in a js.Value and that is
 * known by properties of its own, which a function calling it would not have:
 * an Astro component (isAstroComponentFactory) or a Vue functional component
 * (props, emits). It is the same function in the template. (The functions
 * goesm makes of Go functions have no properties.)
 * @param {Function} x
 */
export const isJSFunction = (x) => Object.keys(x).length > 0;

/**
 * What a component's lookup function gives for a function: a JavaScript
 * function that calls it, or, with a goesm that has callGoMethod (newer than
 * v0.0.1-beta.9), the interface value that holds it.
 * @typedef {((...args: any[]) => any) | { t: object, v: object }} GoFunc
 */

/**
 * The lookup function of a component: func gives the function of a binding,
 * value the value of any as the ABI converts it, and read what the template
 * is shown of it (toTemplate), or of the value of the Ref it is.
 * @typedef {{
 *   func: (name: string) => GoFunc,
 *   value: (name: string) => any,
 *   read: (name: string, host: Host, before: unknown, place: { type?: object }) => unknown,
 * }} Lookup
 */

/**
 * @param {(name: string) => any} f what the setup function returned
 * @returns {Lookup}
 */
export function lookupOf(f) {
  const go = jsabi.goFuncOf?.(f);
  if (go && jsabi.callGoMethod) return new GoLookup(go);
  return {
    func: f,
    value: f,
    read(name, host, before) {
      const v = f(name);
      return toTemplate(isRef(v) ? v.Get() : v, host, before);
    },
  };
}

/**
 * Reads the values of a component without converting what did not change, and
 * without a JavaScript function for each function of each component.
 */
class GoLookup {
  constructor(go) {
    this.go = go;
  }
  func(name) {
    return this.go(jsabi.jsString(name));
  }
  value(name) {
    const x = this.func(name);
    return x === null ? null : goToJS(x.t, x.v, true);
  }
  read(name, host, before, place) {
    const x = this.func(name);
    if (x === null) return null;
    const { t, v } = x;
    // A variable of type any may hold a value of another type now.
    if (place.type !== t) before = undefined;
    place.type = t;
    if (t.methods.has("GosfcRef")) return jsabi.callGoMethod(x, "Get", [], (t, v) => goTo(toTemplate, t, v, host, before));
    return goTo(toTemplate, t, v, host, before);
  }
}

/** Whether a value is a vue.Ref or vue.Computed (package github.com/goesm-dev/gosfc/vue). */
export function isRef(v) {
  return v !== null && typeof v === "object" && typeof v.GosfcRef === "function";
}

/**
 * What shown, toTemplate or show, makes of the Go value v of type t. A value
 * without handles need not be converted to be compared with the one before.
 * @param {typeof toTemplate} shown
 * @param {object} t
 * @param {unknown} v
 * @param {Host} [host]
 * @param {unknown} [before]
 */
function goTo(shown, t, v, host, before) {
  return jsabi.copies(t) ? jsabi.goToJSAgain(t, v, before ?? null) : shown(goToJS(t, v, true), host, before);
}

/**
 * Whether the results of f are known to be no objects.
 * @param {GoFunc} f
 */
export function isScalar(f) {
  const rs = f.t?.results;
  return rs !== undefined && (rs.length === 0 || (rs.length === 1 && (rs[0].kind === Kind.String || rs[0].kind <= Kind.Float64)));
}

/**
 * Calls the Go function f as the ABI does.
 * @param {GoFunc} f
 * @param {any[]} args
 */
export const invoke = (f, args) => (typeof f === "function" ? f(...args) : jsabi.callGoFunc(f, args));

/**
 * Calls the Go function f with the handles of its view arguments, and shows
 * the result, or the Promise of it for a Go function that blocks (channels,
 * ...).
 * @param {GoFunc} f
 * @param {any[]} args
 * @param {Host} [host]
 * @param {unknown} [before] what was shown of the call before
 */
export function callGo(f, args, host, before) {
  let r;
  let several = false; // whether r is an array of the results
  const js = typeof f === "function";
  try {
    if (views && args.length > 0) args = args.map(unview);
    r = js ? f(...args) : jsabi.callGoFunc(f, args, isScalar(f) ? undefined : (t, v, i) => goTo(show, t, v, host, i === undefined ? before : ((several = true), before?.[i])));
  } catch (e) {
    host?.changed();
    throw e;
  }
  // Without callGoFunc, the result is only converted yet.
  if (r instanceof Promise) {
    return r.then(
      (v) => {
        host?.changed();
        return js ? show(v, host) : v;
      },
      (e) => {
        host?.changed();
        throw e;
      },
    );
  }
  host?.changed();
  if (js) return show(r, host, before);
  return several && before !== undefined && r.every((x, i) => Object.is(x, before[i])) ? before : r;
}

/**
 * A value from Go for the template: a function calls Go with the handles of
 * its view arguments and shows its result; other values are shown.
 * @param {unknown} x
 * @param {Host} [host]
 * @param {unknown} [before] what was shown here before
 */
export function toTemplate(x, host, before) {
  if (typeof x !== "function") return show(x, host, before);
  return isJSFunction(x) ? x : (...args) => callGo(x, args, host);
}

/**
 * x with each view in it replaced by its handle, so that Go receives its own
 * objects: a view itself, and the views in arrays and plain objects (the
 * props of a component, an argument such as a slice of pointers), which are
 * copied where they hold one. x itself when it holds no view.
 * @param {unknown} x
 */
export function unview(x) {
  return views && x !== null && typeof x === "object" ? unviewIn(x, new Map()) : x;
}

/**
 * @param {object} x
 * @param {Map<object, object>} done the arrays and plain objects walked so
 *   far, and what they became (a cycle ends at an object being walked)
 */
function unviewIn(x, done) {
  const h = x[VIEW];
  if (h) return h;
  if (!Array.isArray(x)) {
    const proto = Object.getPrototypeOf(x);
    if ((proto !== Object.prototype && proto !== null) || isRaw(x)) return x;
  }
  const seen = done.get(x);
  if (seen) return seen;
  done.set(x, x);
  let out = null;
  for (const k of Object.keys(x)) {
    const v = x[k];
    if (v === null || typeof v !== "object") continue;
    const u = unviewIn(v, done);
    if (u !== v) (out ??= Array.isArray(x) ? x.slice() : { ...x })[k] = u;
  }
  if (out) done.set(x, out);
  return out ?? x;
}

/** The struct type of a Go object, or null for any other value. */
function goStruct(x) {
  const t = classTypes?.get(Object.getPrototypeOf(x)?.constructor);
  return t && t.kind === Kind?.Struct && typeof goToJS === "function" ? t : null;
}

/**
 * x, a value the ABI converted, with the handles in it replaced by views.
 * What is equal in before, the value shown in the same place before, is taken
 * from there, so that an unchanged value is the same value.
 * @param {unknown} x
 * @param {Host} [host]
 * @param {unknown} [before]
 */
export function show(x, host, before) {
  return x === null || typeof x !== "object" ? x : showObject(x, { host, views: null }, before);
}

/**
 * @param {object} x
 * @param {{ host?: Host, views: Map<object, object> | null }} showing the views made by this showing, by handle
 * @param {unknown} before
 */
function showObject(x, showing, before) {
  if (x === before || x[VIEW]) return x;
  if (before === null || typeof before !== "object") before = undefined;
  if (Array.isArray(x)) return showArray(x, showing, Array.isArray(before) ? before : undefined);
  const t = goStruct(x);
  if (t) return view(x, t, showing, before);
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return sameData(x, before) ? before : x;
  if (isRaw(x) || isProxy(x)) return x;
  if (before && (Object.getPrototypeOf(before) !== proto || before[VIEW] || isProxy(before))) before = undefined;
  const keys = Object.keys(x);
  let same = before !== undefined && Object.keys(before).length === keys.length;
  let out = null;
  for (const k of keys) {
    const v = x[k];
    const b = before?.[k];
    if (v !== null && typeof v === "object") {
      const s = showObject(v, showing, b);
      if (s !== v) (out ??= { ...x })[k] = s;
      same &&= s === b;
    } else {
      same &&= Object.is(v, b) && (v !== undefined || k in before);
    }
  }
  return same ? before : (out ?? x);
}

/** showObject for an array. */
function showArray(x, showing, before) {
  if (isProxy(x)) return x;
  if (before && isProxy(before)) before = undefined;
  let same = before !== undefined && before.length === x.length;
  let out = null;
  let moved = null;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    let b = before?.[i];
    if (v !== null && typeof v === "object") {
      // Where items were added, removed or sorted, an item is compared with
      // the one that has the same first field, such as an ID.
      if (before) {
        const id = firstField(v);
        if (id !== undefined && firstField(b) !== id) b = (moved ??= byFirstField(before)).get(id);
      }
      const s = showObject(v, showing, b);
      if (s !== v) (out ??= x.slice())[i] = s;
      same &&= s === before[i];
    } else {
      same &&= Object.is(v, b);
    }
  }
  return same ? before : (out ?? x);
}

/** The value of the first field of an object, if it is a string or a number. */
function firstField(o) {
  if (o === null || typeof o !== "object" || Array.isArray(o)) return undefined;
  for (const k in o) {
    const v = o[k];
    return typeof v === "string" || typeof v === "number" ? v : undefined;
  }
}

function byFirstField(xs) {
  const m = new Map();
  for (const x of xs) {
    const id = firstField(x);
    if (id !== undefined && !m.has(id)) m.set(id, x);
  }
  return m;
}

/** Whether x and y are the same time, the same bytes, or maps of the same plain values. */
function sameData(x, y) {
  if (x instanceof Date) return y instanceof Date && Object.is(x.getTime(), y.getTime());
  if (x instanceof Uint8Array) return y instanceof Uint8Array && x.length === y.length && x.every((b, i) => b === y[i]);
  if (x instanceof Map) return y instanceof Map && x.size === y.size && [...x].every(([k, v]) => y.has(k) && Object.is(v, y.get(k)));
  return false;
}

/** The view of the handle h of struct type t. */
function view(h, t, showing, before) {
  views = true;
  const made = (showing.views ??= new Map());
  const seen = made.get(h);
  if (seen) return seen;
  const { host } = showing;
  const fields = goToJS(t, h, true);
  const keys = Object.keys(fields);
  // A view of the same object with the same plain fields. One with objects in
  // it is made again: what its getters returned is older.
  if (before && before[VIEW] === h && keys.every((k) => (fields[k] === null || typeof fields[k] !== "object") && Object.is(fields[k], before[k]))) {
    made.set(h, before);
    return before;
  }
  const v = {};
  made.set(h, v);
  Object.defineProperty(v, VIEW, { value: h });
  for (const k of keys) {
    const f = fields[k];
    if (f === null || typeof f !== "object") {
      v[k] = f;
      continue;
    }
    let shown;
    Object.defineProperty(v, k, {
      enumerable: true,
      configurable: true,
      get: () => (shown ??= { value: showObject(f, showing, undefined) }).value,
    });
  }
  // The exported methods: own (added by the ABI to a handle it could not see
  // coming) and of the class.
  for (let o = h; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) {
      if (k in v || !/^\p{Lu}/u.test(k) || typeof h[k] !== "function") continue;
      Object.defineProperty(v, k, { value: toTemplate(h[k].bind(h), host), configurable: true });
    }
  }
  return v;
}
