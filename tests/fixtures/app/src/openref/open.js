import { defineComponent, h } from "vue";

// A component that does not close itself, as those of most libraries: a
// template ref to it holds its public instance.
export const Open = defineComponent({
  data: () => ({ n: 1 }),
  methods: {
    add(by) {
      this.n += by;
      return this.n;
    },
  },
  render() {
    return h("span", { class: "open-n" }, String(this.n));
  },
});
