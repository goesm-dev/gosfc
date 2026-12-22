<template>
  <input type="checkbox" :checked="checked" :aria-label="label" @change="emit('change')">
</template>

<script setup lang="ts">
defineProps<{ checked: boolean; label: string }>();
const emit = defineEmits<{ change: [] }>();
</script>
