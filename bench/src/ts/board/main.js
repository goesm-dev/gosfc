import { createApp } from "vue";
import Board from "./Board.vue";

// mount(el, count) mounts a board of count tickets and returns its app.
window.mountBoard = (el, count) => {
  const app = createApp(Board, { count });
  app.mount(el);
  return app;
};
