<template>
  <p :class="where">{{ item.id }} {{ item.name }} {{ item.tags.length }} {{ info?.length }}</p>
</template>

<script setup>
import { onUpdated } from "vue";

const props = defineProps(["where", "item", "info"]);

// The test reads which rows Vue rendered again.
onUpdated(() => (window.updates ??= []).push(`${props.where}:${props.item.id}`));
</script>
