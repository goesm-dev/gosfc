import { createApp } from "vue";
import OpenRef from "./src/openref/OpenRef.vue";

// What the app provides is reachable from Vue's internals of each component:
// probeReads counts how often they were walked.
window.probeReads = 0;
const app = createApp(OpenRef);
app.provide("probe", {
  get value() {
    window.probeReads++;
    return 1;
  },
});
app.mount("#app");
