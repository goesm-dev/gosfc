<template>
  <span v-if="view" :class="view.state">{{ view.text }} {{ view.time }}<em v-if="view.state === 'over'">（期限切れ）</em></span>
  <span v-else>—</span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { type Due, dueState, dueText } from "./ticket";

const props = defineProps<{ due: Due | null; closed: boolean }>();

const view = computed(() => (props.due ? { text: dueText(props.due), time: props.due.time, state: props.closed ? "later" : dueState(props.due) } : null));
</script>
