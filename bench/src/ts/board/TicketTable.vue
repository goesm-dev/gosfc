<template>
  <table>
    <thead>
      <tr><th></th><th>題名</th><th>状態</th><th>優先度</th><th>担当</th><th>期限</th><th>更新</th></tr>
    </thead>
    <tbody>
      <tr v-for="t in tickets" :key="t.id" :class="RowClass(t.id)">
        <td><SelectBox :checked="IsSelected(t.id)" :label="`${t.title} を選択`" @change="Toggle(t.id)" /></td>
        <td><TitleCell :ticket="t" :children="ChildCount(t.id)" :active="IsActive(t.id)" @open="Open" /></td>
        <td><StatusBadge :status="t.status" :progress="t.progress" @advance="Advance(t.id)" /></td>
        <td>{{ PriorityLabel(t.priority) }}</td>
        <td><PeopleList :ids="t.people" /></td>
        <td><DueLabel :due="t.due" :closed="t.status === 'done'" /></td>
        <td>{{ Ago(t.updated) }}</td>
      </tr>
    </tbody>
  </table>
</template>

<script setup lang="ts">
import { computed } from "vue";
import DueLabel from "./DueLabel.vue";
import PeopleList from "./PeopleList.vue";
import SelectBox from "./SelectBox.vue";
import StatusBadge from "./StatusBadge.vue";
import TitleCell from "./TitleCell.vue";
import * as ticket from "./ticket";

const props = defineProps<{ tickets: ticket.Ticket[]; all: ticket.Ticket[]; active: string; selected: Record<string, boolean> }>();
const emit = defineEmits<{ toggle: [id: string]; advance: [id: string]; open: [id: string] }>();

const children = computed(() => ticket.children(props.all));

const IsSelected = (id: string) => props.selected[id] ?? false;
const IsActive = (id: string) => props.active === id;
const ChildCount = (id: string) => children.value[id] ?? 0;
function RowClass(id: string) {
  if (props.active === id) return "active";
  return props.selected[id] ? "selected" : "";
}
const PriorityLabel = (p: number) => ["低", "中", "高"][p];
const Ago = (at: number) => Math.trunc((1790000000 - at) / 3600) + " 時間前";

const Toggle = (id: string) => emit("toggle", id);
const Advance = (id: string) => emit("advance", id);
const Open = (id: string) => emit("open", id);
</script>
