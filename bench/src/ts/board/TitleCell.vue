<template>
  <div>
    <a :href="`/tickets/${ticket.id}`" :aria-current="active ? 'true' : undefined" :class="ticket.status === 'done' ? 'done' : ''" @click.prevent="emit('open', ticket.id)">{{ ticket.title }}</a>
    <div v-if="hasMeta" class="meta">
      <ul v-if="ticket.labels.length > 0">
        <li v-for="label in ticket.labels" :key="label">{{ label }}</li>
      </ul>
      <span v-if="ticket.parent"><Icon name="corner" /> 親: {{ ticket.parent }}</span>
      <span v-if="children > 0">子 {{ children }} 件</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import Icon from "./Icon.vue";
import type { Ticket } from "./ticket";

const props = defineProps<{ ticket: Ticket; children: number; active: boolean }>();
const emit = defineEmits<{ open: [id: string] }>();

const hasMeta = computed(() => props.ticket.labels.length > 0 || props.ticket.parent !== "" || props.children > 0);
</script>
