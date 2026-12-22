<template>
  <section class="board">
    <header>
      <h1>チケット {{ visible.length }} / {{ total }} 件</h1>
      <input v-model="query" type="search" placeholder="検索">
      <button id="sort" type="button" @click="Reverse">並べ替え</button>
      <button id="add" type="button" @click="Add">追加</button>
      <button id="tick" type="button" @click="Tick">{{ ticks }}</button>
    </header>
    <TicketTable :tickets="visible" :all="tickets" :active="active" :selected="selected" @advance="Advance" @toggle="Toggle" @open="Open" />
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import TicketTable from "./TicketTable.vue";
import * as ticket from "./ticket";

const props = defineProps<{ count: number }>();

const tickets = ref(ticket.make(props.count));
const query = ref("");
const desc = ref(false);
const ticks = ref(0);
const active = ref("");
const selected = ref<Record<string, boolean>>({});

const visible = computed(() => ticket.visible(tickets.value, query.value, desc.value));
const total = computed(() => tickets.value.length);

function Reverse() {
  desc.value = !desc.value;
}
function Tick() {
  ticks.value++;
}
function Add() {
  const n = tickets.value.length;
  tickets.value = [...tickets.value, ticket.make(n + 1)[n]];
}
function Advance(id: string) {
  tickets.value = ticket.advance(tickets.value, id);
}
function Open(id: string) {
  active.value = id;
}
function Toggle(id: string) {
  selected.value = { ...selected.value, [id]: !selected.value[id] };
}
</script>
