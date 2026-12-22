// Template bindings for <script setup lang="go">.
//
// The lowered setup function (GosfcSetup) runs the Go block once per component
// instance and returns a lookup function: binding name -> current value,
// converted for JavaScript by goesm's JS calling ABI (convert.js).
//
// Go code mutates ordinary Go variables, which Vue cannot observe, so every
// call of a Go function made through a binding (an event handler) bumps a
// version. What shows Go state depends on it: the binding of a variable, a
// computed ref that reads the value from Go again, and a render that calls a
// Go function. This is Vue's own reactivity system; there is no separate
// renderer or scheduler.
//
// Reading a value again must not look like a change of it: Vue compares by
// identity, and a table would render all its rows because a counter next to
// it was clicked. So a value equal to the one shown before is the one shown
// before, element by element (show in handles.js), and the function of a
// binding is one JavaScript function for the life of the instance.
//
// A binding holding a vue.Ref (package github.com/goesm-dev/gosfc/vue) reads
// as the Ref's value and is followed by Vue whoever sets it (a timer, a
// goroutine, another component); v-model and ref="..." write it with Set.
// A Go function called from the template that reads a Ref is followed the
// same way, since the Ref is read during the render.
//
// A block that declares `type Props struct {...}` receives the component's
// props (its fields, declared as Vue props) as a Props value, and receives
// each of them again when it changes: the bindings are then read again, and
// watchers and computeds made with the vue package during setup re-run.
//
// A screen has thousands of components such as an icon or a badge, so what
// an instance does and holds is kept small: a function is looked up when it
// is first called, and hooks are registered only where they are needed.

import { computed, getCurrentInstance, onBeforeUpdate, onUpdated, shallowRef, toRaw } from "vue";
import { defaultToGo, propNames, propToGo } from "gosfc:convert.js";
import { callGo, isJSFunction, show, toTemplate, unview } from "gosfc:handles.js";

/**
 * A field of Props: its key in the props object, the name it is declared by
 * as a Vue prop, the prop for its Go name where that is spelled differently,
 * and its zero value.
 * @typedef {{ key: string, name: string, alias: string, zero: unknown }} Field
 */

/** The fields of the Props of a block, by its GosfcProps function. */
const fieldsOf = new WeakMap();

const camelize = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());
// Vue keeps these names for itself.
const RESERVED = new Set(["key", "ref"]);

/**
 * The options of the Vue props a block's Props fields are declared as: a
 * field whose zero value is a boolean is a Boolean prop, so that Vue casts
 * a bare attribute (<Child open />) to true and a missing one to false; a
 * field with a default tag has that default. Other fields take any value,
 * which the bridge converts to the field's type. A field may also be given
 * by its Go name (Size="3" for the prop size).
 * @param {() => Record<string, unknown>} props zero value of the block's Props
 * @param {Record<string, string>} [defaults] the `default` tags of the fields, by key
 * @returns {Record<string, { type: BooleanConstructor | null, default?: unknown }>}
 */
export function propOptions(props, defaults = {}) {
  const zero = props();
  /** @type {Record<string, { type: BooleanConstructor | null, default?: unknown }>} */
  const out = {};
  const fields = [];
  for (const [key, name] of propNames(zero)) {
    const alias = camelize(key);
    fields.push({ key, name, alias: alias === name ? "" : alias, zero: zero[key] });
    if (name in out || RESERVED.has(name)) continue;
    out[name] = { type: typeof zero[key] === "boolean" ? Boolean : null };
    if (key in defaults) out[name].default = defaultToGo(zero[key], defaults[key]);
  }
  for (const { alias } of fields) if (alias && !(alias in out) && !RESERVED.has(alias)) out[alias] = { type: null };
  fieldsOf.set(props, fields);
  return out;
}

/** The Go side of a component instance. */
class Bridge {
  /**
   * @param {import("vue").ComponentInternalInstance} instance
   * @param {boolean} passesOn
   */
  constructor(instance, passesOn) {
    this.instance = instance;
    this.passesOn = passesOn;
    // Go state may have changed whenever this has.
    this.version = shallowRef(0);
    this.patching = false;
    this.guarded = false; // whether patching is kept
    /** @type {(name: string) => any} */
    this.lookup = null;
    /** @type {((...args: any[]) => any)[]} The functions called so far, by their index in the glue. */
    this.funcs = [];
    /** @type {unknown[] | null} The last results of functions without arguments, by the same index. */
    this.results = null;
    // Those of calls with arguments, by function and arguments, in the
    // current render and in the one before. The tree the instance shows
    // tells the renders apart.
    /** @type {Map<string, unknown> | null} */
    this.calls = null;
    /** @type {Map<string, unknown> | null} */
    this.callsBefore = null;
    this.tree = null;
    /** @type {Field[] | null} */
    this.fields = null;
    /** @type {Record<string, unknown>} The Vue props, whose reads Vue tracks, */
    this.declared = null;
    /** @type {Record<string, unknown>} and the object behind them. */
    this.props = null;
    /** @type {unknown[] | null} What the Go side has of them, by field. */
    this.given = null;
    /** @type {((props: Record<string, unknown>, key: string) => boolean) | null} */
    this.setProps = null;
  }

  /**
   * Go state may have changed: what shows it is read again.
   *
   * A Go function called while Vue renders the component (a call in the
   * template) or patches the page with what it rendered (a function ref,
   * :ref="(el) => SetEl(el)") must not invalidate what the render read: the
   * render would run again, and call the function again, forever. Any other
   * call (an event handler) may have changed Go state. Vue sets no current
   * instance while it patches, so the patch is the time until the instance
   * is mounted, and later from the hook before it updates to the hook after
   * (or, should that not run because the render failed, to the end of the
   * task: Vue patches synchronously, and event handlers run in tasks of
   * their own). Most components never call Go but to render, so the hooks are
   * registered by the first call from elsewhere. Should that be in a patch,
   * the component renders once more, now with the hooks.
   */
  changed() {
    const { instance } = this;
    if (!instance.isMounted || this.patching || getCurrentInstance()) return;
    if (!this.guarded) {
      this.guarded = true;
      onBeforeUpdate(() => {
        this.patching = true;
        queueMicrotask(() => (this.patching = false));
      }, instance);
      onUpdated(() => (this.patching = false), instance);
    }
    this.version.value++;
  }

  /**
   * Calls the Go function of a binding, the i-th of the glue.
   * @param {number} i
   * @param {string} name
   * @param {any[]} args
   */
  call(i, name, args) {
    // A render that calls a Go function shows Go state.
    this.version.value;
    const f = (this.funcs[i] ??= this.lookup(name));
    const r = callGo(f, args, this);
    if (r === null || typeof r !== "object" || r instanceof Promise) return r;
    // What a child component or a directive receives is compared with what
    // it received before.
    if (!this.passesOn || !getCurrentInstance()) return show(r, this);
    if (args.length === 0) {
      const results = (this.results ??= []);
      return (results[i] = show(r, this, results[i]));
    }
    let key = String(i);
    for (const a of args) {
      if (a !== null && typeof a === "object") return show(r, this);
      key += "\0" + String(a);
    }
    if (!this.calls || this.tree !== this.instance.subTree) {
      this.tree = this.instance.subTree;
      this.callsBefore = this.calls;
      this.calls = new Map();
    }
    const v = show(r, this, this.calls.get(key) ?? this.callsBefore?.get(key));
    this.calls.set(key, v);
    return v;
  }

  /**
   * The value of a binding that does not change: a constant, or a component
   * or function imported with //goesm:import.
   * @param {string} name
   */
  constant(name) {
    const v = this.lookup(name);
    if (typeof v !== "function" || isJSFunction(v)) return v;
    return (...args) => {
      this.version.value;
      const r = callGo(v, args, this);
      return r instanceof Promise ? r : show(r, this);
    };
  }

  /**
   * A value of Go that a parent component reads (vue.Expose).
   * @param {unknown} v
   */
  show(v) {
    return toTemplate(v, this);
  }

  /**
   * The binding of a variable, as a ref.
   * @param {string} name
   */
  binding(name) {
    const read = () => {
      this.version.value; // read again after any Go call
      return this.lookup(name);
    };
    return computed({
      get: (before) => {
        const v = read();
        // A Go function held by a Ref changes Go state like any other.
        // A pointer to a struct with methods is shown as a view of its
        // fields and methods (handles.js).
        return toTemplate(isRef(v) ? v.Get() : v, this, before);
      },
      set: (x) => {
        const v = read();
        if (!isRef(v) || typeof v.Set !== "function") throw new TypeError(`${name} is not a vue.Ref; only a Ref can be written from the template`);
        // ref="..." sets the same element after every render; only a new
        // value updates what read the Ref.
        x = unview(x);
        if (!Object.is(x, v.Peek())) v.Set(x);
      },
    });
  }

  /**
   * Starts the props of a block with Props: returns them for the setup.
   * @param {Field[]} fields
   * @param {Record<string, unknown>} declared the Vue props the fields are declared as
   */
  startProps(fields, declared) {
    this.fields = fields;
    this.declared = declared;
    this.props = toRaw(declared);
    this.given = fields.map((f) => propOf(f, this.props));
    return this.goProps();
  }

  /** The props object with what the parent gives. */
  goProps() {
    const props = {};
    this.fields.forEach((f, i) => setField(props, f, this.given[i]));
    return props;
  }

  /** Gives the Go side the props that changed. */
  syncProps() {
    const { fields, given } = this;
    let changed = false;
    for (let i = 0; i < fields.length; i++) {
      const v = propOf(fields[i], this.props);
      if (Object.is(v, given[i])) continue;
      given[i] = v;
      changed = true;
      this.setProps ??= this.lookup("gosfc:props");
      // synth does not know the fields of an embedded struct.
      if (!this.setProps(setField({}, fields[i], v), fields[i].key)) this.setProps(this.goProps(), "");
    }
    if (changed) this.version.value++;
  }

  /**
   * Read by the vue package's watchers and computeds made during setup
   * (gosfcProps), which follow the props: reads them through Vue's proxy,
   * and hands them on when they changed before the component updates.
   */
  get value() {
    for (const f of this.fields) propOf(f, this.declared);
    this.syncProps();
    return 0;
  }
}

/** What the parent gives for the field f, or undefined. */
function propOf(f, props) {
  const v = f.alias ? props[f.alias] : undefined;
  return v === undefined ? props[f.name] : v;
}

/** Sets the field f of the props object o. One not given keeps its zero value. */
function setField(o, f, v) {
  // A Go object the parent's template passes (a view of a handle) is the Go
  // object again.
  if (v !== undefined) o[f.key] = propToGo(f.zero, unview(v));
  return o;
}

/**
 * @param {(props?: any) => (name: string) => unknown} setup
 * @param {string} _version hash of the lowered Go code; only there so that
 *   the generated script changes when the Go code does (HMR)
 * @param {boolean} passesOn whether the template gives components or
 *   directives values, which they compare by identity (compile.js)
 * @param {() => Record<string, unknown>} [props] zero value of the block's Props
 * @param {Record<string, unknown>} [declared] the Vue props the Props fields are declared as
 */
export function useGo(setup, _version, passesOn, props, declared) {
  const instance = getCurrentInstance();
  const bridge = new Bridge(instance, passesOn);
  instance.gosfc = bridge; // for vue.Expose
  if (props) {
    // Read by the vue package's watchers and computeds made during setup.
    instance.gosfcProps = bridge;
    bridge.lookup = setup(bridge.startProps(fieldsOf.get(props), declared));
    onBeforeUpdate(() => bridge.syncProps());
  } else {
    bridge.lookup = setup();
  }
  return bridge;
}

// isRef reports whether a binding value is a vue.Ref of the gosfc vue
// package (a goesm handle with the marker method GosfcRef).
function isRef(v) {
  return v !== null && typeof v === "object" && typeof v.GosfcRef === "function";
}
