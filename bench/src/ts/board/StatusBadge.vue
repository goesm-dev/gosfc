<template>
  <button type="button" class="badge" :class="`badge-${status}`" @click="emit('advance')"><Icon :name="icons[status]" />{{ statusLabel(status) }}<small v-if="status === 'active'"> {{ progress }}%</small></button>
</template>

<script setup lang="ts">
import Icon from "./Icon.vue";
import { statusLabel } from "./ticket";

defineProps<{ status: string; progress: number }>();
const emit = defineEmits<{ advance: [] }>();

const icons: Record<string, string> = { open: "circle", active: "dot", review: "eye", done: "check" };
</script>
