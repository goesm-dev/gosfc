<template>
  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="paths[name]" /></svg>
</template>

<script setup lang="ts">
defineProps<{ name: string }>();

const paths: Record<string, string> = {
  circle: "M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20",
  dot: "M12 10a2 2 0 1 0 0 4a2 2 0 1 0 0-4",
  eye: "M2 12s4-7 10-7s10 7 10 7s-4 7-10 7s-10-7-10-7",
  check: "M5 12l5 5l9-10",
  corner: "M5 5v8h12",
};
</script>
